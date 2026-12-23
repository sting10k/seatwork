import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Message } from "../server/coordination/store";
import type { TurnEvent } from "../server/host";
import { Knowledge, type DecisionsPolicy, type KnowledgePolicy } from "../server/knowledge/index";
import type { OwnSwitches } from "../server/orchestration/registry";
import { KnowledgeRefused } from "../server/knowledge/refused";
import { withoutMail } from "../server/coordination/envelope";
import { lintStatement, promptBlock, topicOf } from "../server/knowledge/decisions";
import { eventOf } from "../server/paseo/timeline";
import { entriesOf, RECORD_LIMITS, turnRef } from "../server/knowledge/record";
import { ftsQueries, pack } from "../server/knowledge/search";
import { KnowledgeStore, type Found, type Source } from "../server/knowledge/store";
import { DecisionStore } from "../server/knowledge/decisions-store";
import { SQL_DIR } from "../server/paths";
import { Sqlite, storeStats } from "../server/sqlite";
import { BRIEF } from "./support/timeline";
import { ROLES, ROOM_ROLE, rolesWhere, traits } from "../shared/workflow";
import { toolNamesOf, toolsOf } from "../server/room/tool-table";
import settings from "../shared/settings.json";
import bounds from "../shared/knowledge.json";
import mailConfig from "../shared/mail.json";
import { pagesWritten, plansOf } from "./support/plans";

shipSql();

const POLICY: KnowledgePolicy = { mode: "on", keepDays: 60 };
const DECISIONS: DecisionsPolicy = { mode: "on", keepDays: 60 };
/** A role whose prompt carries the room's and its project's decisions, and roles whose prompt carries neither: one aware of the room, one not. */
const TOLD = rolesWhere((traits) => traits.told?.includes("project") === true)[0];
const UNAWARE = rolesWhere((traits) => traits.unaware === true && !traits.narrates)[0];
const BRIEFS = rolesWhere((traits) => traits.briefs === true)[0];
const WATCHER = rolesWhere((traits) => traits.watches === true)[0];
let homes = 0;

/** A district over its own folders; `mail` stands in for the mail store a reader keeps its place in. */
function district(
  options: {
    policy?: KnowledgePolicy;
    decisions?: DecisionsPolicy;
    mail?: (Message & { to: string[] })[];
    now?: () => Date;
    taskOf?: (agent: string) => string;
    threadsOf?: (agent: string) => string[];
    roleOf?: (agent: string) => string | undefined;
    decides?: (agent: string) => readonly ("room" | "project")[];
    own?: (root: string) => Pick<OwnSwitches, "knowledge" | "decisions">;
  } = {},
) {
  const home = join(ROOM_HOME, `knowledge-${(homes += 1)}`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const project = join(home, "project");
  const lines: string[] = [];
  const knowledge = new Knowledge({
    roomDir: join(home, "room"),
    decisionsDir: join(home, "decisions"),
    policy: () => options.policy ?? POLICY,
    decisions: () => options.decisions ?? DECISIONS,
    own: options.own ?? (() => ({})),
    projectOf: (agent) => (agent.startsWith("hq") ? null : project),
    projects: () => [project],
    projectsNamed: (word) => (word === project || word === "project" ? [project] : []),
    mailAfter: (root, id, limit) =>
      root === project ? (options.mail ?? []).filter((mail) => mail.id > id).slice(0, limit) : [],
    seen: (reader) => (reader.startsWith("lead") || reader.startsWith("hq") ? null : [reader]),
    seatNamed: () => null,
    isRoomSeat: (agent) => agent.startsWith("hq"),
    roleOf: options.roleOf ?? (() => TOLD),
    decides:
      options.decides ?? ((agent) => (agent.startsWith("hq") ? ["room"] : agent.startsWith("sup") ? ["project"] : [])),
    taskOf: options.taskOf ?? (() => "T-1"),
    homeOf: (root: string) => root,
    rootOf: () => project,
    threadsOf: options.threadsOf ?? (() => []),
    followupsOpen: () => 0,
    busyTimeoutMs: 1000,
    decided: () => {},
    now: options.now,
    log: (line) => lines.push(line),
  });
  /** The folder of the record the district keeps for `root`, the room's for null. */
  const recordDir = (root: string | null) => (root ? join(root, "knowledge") : join(home, "room"));
  return {
    knowledge,
    project,
    lines,
    home,
    /** The rows of `sql` in the record of `root`, read on the test's own connection. */
    rows: (root: string | null, sql: string) => rowsIn(join(recordDir(root), "knowledge.db"), sql),
    /** The rows of `sql` in the decisions store, read on the test's own connection. */
    decisionRows: (sql: string) => rowsIn(join(home, "decisions", "decisions.db"), sql),
    /** A handle of the test's own on the record of `root`, which the test closes. */
    record: (root: string | null) => new KnowledgeStore(recordDir(root), 1000, options.now),
    /** A handle of the test's own on the decisions store, which the test closes. */
    decisionStore: () => new DecisionStore(join(home, "decisions"), 1000, options.now),
  };
}

/** The rows of `sql` in the store file `file`, on a connection opened and closed for it. */
function rowsIn(file: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

/** The stores a district holds open, as it opened them: its records by folder, and its decisions. */
const heldBy = (knowledge: Knowledge) =>
  knowledge as unknown as { stores: Map<string, KnowledgeStore>; decisionStore: DecisionStore | null };

const turn = (agent: string, events: TurnEvent[], extra: { turnId?: string | null; opener?: string | null } = {}) => ({
  agent,
  opener: extra.opener ?? null,
  role: "peer",
  task: "T-1",
  turnId: extra.turnId === undefined ? `turn-${agent}` : extra.turnId,
  outcome: "completed",
  events,
  startedAt: new Date().toISOString(),
});

const ask = (knowledge: Knowledge, agent: string, args: Record<string, unknown>) =>
  (args.do === "list" ? knowledge.actDecisions(agent, args) : knowledge.actKnowledge(agent, args)) as Record<
    string,
    unknown
  >;

/** A turn source started at `at`. */
const sourceAt = (ref: string, at: string, task = "T-1", agent = "peer"): Source => ({
  kind: "turn",
  ref,
  agent,
  role: "peer",
  task,
  startedAt: at,
  endedAt: at,
  outcome: "completed",
  audience: [agent],
});

/** A mail on T-1 as the mail store hands it to the reader; `extra` overrides any field. */
const letter = (
  id: number,
  subject: string,
  sender: string,
  body: string,
  extra: Partial<Message & { to: string[] }> = {},
): Message & { to: string[] } => ({
  id,
  at: `2026-10-14T0${id}:00:00.000Z`,
  thread: "T-1",
  replyTo: null,
  sender,
  senderRole: "lead",
  signal: subject.split(":")[0],
  subject,
  body,
  file: null,
  files: [],
  needs: "nothing",
  why: "",
  answeredAt: null,
  answeredBy: null,
  to: ["peer-a"],
  ...extra,
});

/** A record store in a folder of its own. */
function storeIn(name: string, now?: () => Date): KnowledgeStore {
  const dir = join(ROOM_HOME, `knowledge-${name}`);
  rmSync(dir, { recursive: true, force: true });
  return new KnowledgeStore(dir, 1000, now);
}

const dbOf = (store: KnowledgeStore) => (store as unknown as { db: DatabaseSync }).db;

/** `count` says for the entries of a source, each "<word> <ordinal>". */
const says = (count: number, word: string) =>
  Array.from({ length: count }, (_, ordinal) => ({
    ordinal,
    kind: "say" as const,
    text: `${word} ${ordinal}`,
    exitCode: null,
  }));

/** `total` entries of `word` in turns of `per` entries at most, as a turn's record keeps them, the turns an hour apart from `at`, their refs `<ref>-<n>`. */
function addTurns(
  store: KnowledgeStore,
  ref: string,
  at: string,
  total: number,
  word: string,
  per: number = RECORD_LIMITS.entries,
): void {
  for (let n = 0; n * per < total; n += 1)
    store.add(
      sourceAt(`${ref}-${n}`, new Date(Date.parse(at) + n * 3_600_000).toISOString()),
      says(Math.min(per, total - n * per), word),
    );
}

/** The pages `work` writes to a store's file, as its write-ahead log counts them: another connection empties the log first. */

test("a turn is kept once as entries: typed words, the start brief, mail taken out, secrets hidden", () => {
  const events: TurnEvent[] = [
    { kind: "prompt", text: "Add the login endpoint" },
    {
      kind: "prompt",
      text: '<mail id="4" from="lead" subject="REVIEW: x" needs="nothing" thread="T-1">\nlooks fine\n</mail>\n\nuse pnpm',
    },
    { kind: "think", text: "my private reasoning" },
    {
      kind: "shell",
      command: "cat .env",
      exitCode: 0,
      output: `STRIPE_SK=sk_live_${["abcdefgh", "ijklmnop1234"].join("")}`,
      status: "completed",
    },
    { kind: "shell", command: "npm test", exitCode: 1, output: "1 failing", status: "completed" },
    { kind: "tool", name: "Skill", label: "debugging", status: "completed" },
    { kind: "say", text: "Done; OPENAI_API_KEY=sk-proj-aaaaaaaaaaaaaaaaaaaaaaaa was not needed" },
  ];
  const entries = entriesOf(events, true);
  assert.deepEqual(
    entries.map((entry) => `${entry.ordinal}:${entry.kind}`),
    ["0:prompt", "1:owner", "3:shell", "4:shell", "5:tool", "6:say"],
    "a seat's reasoning is not kept",
  );
  assert.equal(entries[1].text, "use pnpm", "mail is read from the mail store, not from the prompt that carried it");
  assert.match(entries[2].text, /output not kept/);
  assert.equal(entries[3].exitCode, 1);
  assert.ok(!entries[5].text.includes("sk-proj-aaaa"));
  const passed = entriesOf(
    [
      {
        kind: "shell",
        command: "npm test",
        exitCode: 0,
        output: `${"ok ".repeat(500)}all passed`,
        status: "completed",
      },
    ],
    false,
  )[0].text;
  assert.ok(passed.endsWith("all passed") && passed.length <= "$ npm test\n".length + RECORD_LIMITS.passedOutput);

  const { knowledge } = district();
  knowledge.turnStarted("peer-a");
  assert.equal(knowledge.turnEnded(turn("peer-a", events, { opener: "lead" })), true);
  assert.equal(knowledge.turnEnded(turn("peer-a", events, { opener: "lead" })), false, "kept once");
  assert.equal(turnRef("peer-a", null, events, "t1"), turnRef("peer-a", null, [...events], "t1"));
  assert.notEqual(
    turnRef("peer-a", null, events, "t1"),
    turnRef("peer-a", null, events, "t2"),
    "a repeat is a new turn",
  );
  const kinds = ask(knowledge, "peer-a", { do: "search", q: "login endpoint" }).hits as { kind: string }[];
  assert.deepEqual(
    kinds.map((hit) => hit.kind),
    ["prompt"],
    "the first prompt of a seat another seat opened is that seat's brief",
  );

  const long = Array.from({ length: RECORD_LIMITS.entries + 40 }, (_, i): TurnEvent =>
    i === 70 ? { kind: "prompt", text: "stop and use yarn" } : { kind: "say", text: `step ${i}` },
  );
  const kept = entriesOf(long, false);
  assert.equal(kept.length, RECORD_LIMITS.entries + 1);
  assert.deepEqual(
    [kept[0].ordinal, kept.at(-1)!.ordinal],
    [0, RECORD_LIMITS.entries + 39],
    "head and end, a gap between",
  );
  assert.ok(
    kept.some((entry) => entry.kind === "owner" && entry.ordinal === 70),
    "a person's words are never cut",
  );
  knowledge.close();
});

test("search reads words in any form, finds more with other phrasings, and keeps accented words apart", () => {
  const { knowledge } = district();
  knowledge.turnEnded(
    turn("peer-b", [
      { kind: "say", text: "The tests failed on the login form" },
      { kind: "say", text: "Switched the session store to Redis" },
      { kind: "prompt", text: "đừng mock DB" },
      { kind: "prompt", text: "dùng pnpm" },
    ]),
  );
  const hits = (args: Record<string, unknown>) =>
    (ask(knowledge, "peer-b", { do: "search", ...args }).hits as { address: string; text: string }[]).map(
      (hit) => hit.address,
    );
  assert.deepEqual(hits({ q: "test fails" }), ["turn:peer-b:turn-peer-b#0"], "porter reads tests and test as one word");
  assert.deepEqual(hits({ q: "cache backend" }), []);
  assert.deepEqual(hits({ q: "cache backend", also: ["Redis session"] }), ["turn:peer-b:turn-peer-b#1"]);
  assert.deepEqual(hits({ q: "dùng" }), ["turn:peer-b:turn-peer-b#3"], "đừng (don't) is not dùng (use)");
  assert.deepEqual(hits({ q: "login", kinds: ["owner"] }), []);
  const understood = ask(knowledge, "peer-b", { do: "search", q: "login redis" }).understood as { matched: string }[];
  assert.deepEqual(
    understood.map((one) => one.matched),
    ["any"],
    "no entry has both words: any of them is tried",
  );
  assert.throws(() => knowledge.actKnowledge("peer-b", { do: "search", q: "x", kinds: ["poem"] }), KnowledgeRefused);
  assert.throws(() => knowledge.actKnowledge("peer-b", { do: "nothing" }), KnowledgeRefused);
  assert.throws(() => ask(knowledge, "peer-b", { do: "search", q: "login", since: "yesterday" }), /`since` is/);
  knowledge.close();
});

test("view and expand read by address; an address whose turn is past its days says expired", () => {
  let now = new Date("2026-10-01T00:00:00Z");
  const { knowledge } = district({ now: () => now });
  knowledge.turnStarted("peer-c");
  knowledge.turnEnded(
    turn(
      "peer-c",
      Array.from({ length: 12 }, (_, i): TurnEvent => ({ kind: "say", text: `line ${i}` })),
    ),
  );
  const view = ask(knowledge, "peer-c", { do: "view", address: "turn:peer-c:turn-peer-c#4" });
  assert.deepEqual(
    (view.entries as { text: string }[]).map((entry) => entry.text),
    ["line 4"],
  );
  const around = ask(knowledge, "peer-c", { do: "expand", address: "turn:peer-c:turn-peer-c#4", around: 2 });
  assert.deepEqual(
    (around.entries as { text: string }[]).map((entry) => entry.text),
    ["line 2", "line 3", "line 4", "line 5", "line 6"],
  );
  assert.throws(() => knowledge.actKnowledge("peer-c", { do: "view", address: "nowhere" }), KnowledgeRefused);

  now = new Date("2026-12-15T00:00:00Z");
  assert.equal(knowledge.expire([]), 12);
  assert.deepEqual(ask(knowledge, "peer-c", { do: "view", address: "turn:peer-c:turn-peer-c#4" }), {
    address: "turn:peer-c:turn-peer-c#4",
    expired: true,
    entries: [],
  });
  knowledge.close();
});

test("a pack is chosen by a fixed formula into its budget, read in order, failures marked and repeats counted", () => {
  const at = (day: number) => `2026-10-0${day}T00:00:00.000Z`;
  const found = (
    id: number,
    day: number,
    kind: Found["kind"],
    text: string,
    exitCode: number | null = null,
  ): Found => ({
    id,
    kind,
    ordinal: id,
    text,
    exitCode,
    source: {
      kind: "turn",
      ref: `s:${day}`,
      agent: "peer",
      role: "peer",
      task: "T-1",
      startedAt: at(day),
      outcome: "completed",
      audience: ["peer"],
    },
  });
  const pool = [
    found(1, 1, "read", "src/a.ts"),
    found(2, 1, "owner", "use pnpm"),
    found(3, 2, "shell", "$ npm test\n1 failing", 1),
    found(4, 3, "say", "fixed"),
    found(5, 3, "say", "fixed"),
    found(6, 3, "change", "y".repeat(500)),
  ];
  const packed = pack("T-1", pool, 60);
  assert.deepEqual(
    packed.items.map((item) => `${item.address} ${item.trust}`),
    ["turn:s:1#1 turn", "turn:s:1#2 turn", "turn:s:2#3 failed command", "turn:s:3#4 turn"],
  );
  assert.deepEqual(packed.left, { budget: 1, repeated: 1 });
  assert.ok(packed.used <= 60);
  assert.deepEqual(pack("T-1", pool, 60), packed, "the same pool packs the same way");
});

test("a mail the reader never kept, as a quiet one replaced before it was read, says so; one past its days says expired", () => {
  let now = new Date("2026-10-14T05:00:00Z");
  const box = [1, 3, 4].map((id) => letter(id, `TURN ENDED: part ${id}`, "peer-e", `part ${id} built`));
  const { knowledge } = district({ mail: box, now: () => now });
  assert.equal(knowledge.readMail(), 3);
  assert.deepEqual(ask(knowledge, "lead-1", { do: "view", address: "mail:2#0" }), {
    address: "mail:2#0",
    kept: "never",
    entries: [],
  });
  now = new Date("2026-12-13T02:00:00Z");
  knowledge.expire([]);
  assert.deepEqual(ask(knowledge, "lead-1", { do: "view", address: "mail:1#0" }), {
    address: "mail:1#0",
    expired: true,
    entries: [],
  });
  knowledge.close();
});

test("mail is read once from where the reader stopped, each mail kept for its sender and readers, secrets hidden", () => {
  const to = ["peer-d"];
  const box = [
    letter(
      1,
      "REJECT: the login form",
      "lead-1",
      "The form posts the password in clear; token=Zx9Qw8Er7Ty6Ui5Op4 leaked",
      { to },
    ),
    letter(2, "ROTATION FAILED: peer-d was archived before its handoff", "room", "Nothing was started for it", {
      senderRole: "system",
      to,
    }),
  ];
  const { knowledge, project, rows } = district({ mail: box });
  assert.equal(knowledge.readMail(), 2);
  assert.equal(knowledge.readMail(), 0, "nothing is read twice");
  box.push(letter(3, "ACCEPT: the login form", "lead-1", "Good", { to }));
  assert.equal(knowledge.readMail(), 1);
  const hits = ask(knowledge, "peer-d", { do: "search", q: "login form", kinds: ["mail"] }).hits as { text: string }[];
  assert.equal(hits.length, 2);
  assert.ok(!JSON.stringify(hits).includes("Zx9Qw8Er7Ty6Ui5Op4"));
  const kept = rows(project, "SELECT ref, audience FROM sources ORDER BY ref") as { ref: string; audience: string }[];
  assert.deepEqual(
    kept.map((row) => `${row.ref}:${row.audience}`),
    ["1:lead-1,peer-d", "2:room,peer-d", "3:lead-1,peer-d"],
  );
  knowledge.close();
});

test("a mail is kept in the record whole up to the owner's 32,000 characters, its subject and body together; past them it is cut, with a line that says so", () => {
  const most = 32_000;
  const to = ["peer-k"];
  const sized = (id: number, length: number) =>
    letter(id, `report ${id}`, "lead-1", "b".repeat(length - `report ${id}\n\n`.length), { to });
  const { knowledge, project, rows } = district({ mail: [sized(1, most), sized(2, most + 1)] });
  assert.equal(knowledge.readMail(), 2);
  const kept = rows(
    project,
    "SELECT s.ref, e.text FROM entries e JOIN sources s ON s.id = e.source_id WHERE e.kind = 'mail' ORDER BY s.ref",
  ) as { ref: string; text: string }[];
  assert.deepEqual(
    kept.map((row) => [row.ref, row.text.length]),
    [
      ["1", most],
      ["2", most + "\n[cut by the room at 32000 characters]".length],
    ],
  );
  assert.ok(kept[1].text.endsWith("b\n[cut by the room at 32000 characters]"), kept[1].text.slice(-60));
  knowledge.close();
});

test("old entries go in slices with their sources, the full-text index follows, and freed pages go back", () => {
  const store = storeIn("expire");
  addTurns(store, "old", "2026-01-01T00:00:00.000Z", 4500, "old word");
  store.add(sourceAt("new", "2026-10-01T00:00:00.000Z"), says(1, "new word"));
  const cut = new Date("2026-06-01T00:00:00Z");
  assert.equal(store.expire(cut, Infinity, [], []), 4500);
  const db = dbOf(store);
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  assert.equal(count("SELECT count(*) AS n FROM entries"), 1);
  assert.equal(count("SELECT count(*) AS n FROM sources"), 1);
  assert.equal(count("SELECT count(*) AS n FROM entries_fts WHERE entries_fts MATCH 'old'"), 0);
  db.exec("INSERT INTO entries_fts (entries_fts, rank) VALUES ('integrity-check', 1)");
  assert.equal(
    (db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count,
    0,
    "freed pages go back",
  );
  store.close();
});

test("a seat reads what it and the seats under it saw: a reviewer does not read the turns it reviews", () => {
  const { knowledge } = district({
    mail: [
      letter(1, "REVIEW: the cache layer", "lead-1", "Read the cache layer with fresh eyes", {
        needs: "reply",
        to: ["lens-1"],
      }),
    ],
  });
  knowledge.turnEnded(turn("peer-g", [{ kind: "say", text: "The cache layer keeps stale entries on purpose" }]));
  knowledge.readMail();
  const hits = (reader: string) =>
    (ask(knowledge, reader, { do: "search", q: "cache layer" }).hits as { kind: string }[]).map((hit) => hit.kind);
  assert.deepEqual(hits("lead-1").sort(), ["mail", "say"], "the lead reads the turn under it and the mail it sent");
  assert.deepEqual(hits("lens-1"), ["mail"], "the reviewer reads the mail sent to it, not the turn it reviews");
  assert.throws(
    () => knowledge.actKnowledge("lens-1", { do: "view", address: "turn:peer-g:turn-peer-g#0" }),
    /not yours to read/,
  );
  knowledge.close();
});

test("an open seat's first turn, which holds its brief, stays past the days and the cap with its entries; a seat's later turns and a closed seat's first go", () => {
  const store = storeIn("open-first");
  store.add({ ...sourceAt("open-mail", "2025-12-31T00:00:00.000Z", "T-1", "open"), kind: "mail" }, says(1, "mail"));
  store.add(sourceAt("open-1", "2026-01-01T00:00:00.000Z", "T-1", "open"), says(3, "brief"));
  store.add(sourceAt("open-2", "2026-01-02T00:00:00.000Z", "T-1", "open"), says(3, "later"));
  // a first turn the record kept no entry of is still the seat's first: its next turn is not taken for it
  store.add(sourceAt("quiet-1", "2026-01-01T00:00:00.000Z", "T-4", "quiet"), []);
  store.add(sourceAt("quiet-2", "2026-01-02T00:00:00.000Z", "T-4", "quiet"), says(3, "later"));
  store.add(sourceAt("gone-1", "2026-01-01T00:00:00.000Z", "T-2", "gone"), says(3, "brief"));
  store.add(sourceAt("new", "2026-10-01T00:00:00.000Z", "T-3", "new"), says(3, "new"));
  const refs = () =>
    (dbOf(store).prepare("SELECT ref FROM sources ORDER BY ref").all() as { ref: string }[]).map((row) => row.ref);
  const entries = () => (dbOf(store).prepare("SELECT count(*) AS n FROM entries").get() as { n: number }).n;
  store.expire(new Date("2026-06-01T00:00:00Z"), Infinity, ["open", "quiet"], []);
  assert.deepEqual(
    refs(),
    ["new", "open-1", "quiet-1"],
    "an open seat's first turn went with the days, or another source stayed",
  );
  assert.equal(entries(), 6, "the entries of an open seat's first turn went with the days");
  store.expire(new Date("2026-01-01T00:00:00Z"), 0, ["open", "quiet"], []);
  assert.deepEqual(refs(), ["new", "open-1", "quiet-1"]);
  assert.equal(entries(), 3, "the entries of an open seat's first turn went past the cap, or the others stayed");
  store.expire(new Date("2026-06-01T00:00:00Z"), Infinity, [], []);
  assert.deepEqual(refs(), ["new"], "the first turn of a seat no longer open stayed");
  store.close();
});

test("past its entry cap a store gives up its oldest entries first, and no more than it is over", () => {
  const store = storeIn("cap");
  addTurns(store, "older", "2026-10-01T00:00:00.000Z", 4500, "w", 150);
  store.add(sourceAt("newer", "2026-10-03T00:00:00.000Z"), says(1, "kept"));
  const longAgo = new Date("2026-01-01T00:00:00Z");
  assert.equal(store.expire(longAgo, 3000, [], []), 1501);
  const db = dbOf(store);
  const oldest = db
    .prepare(
      `SELECT s.ref, min(e.ordinal) AS n FROM entries e JOIN sources s ON s.id = e.source_id
         GROUP BY s.id ORDER BY s.started_at LIMIT 1`,
    )
    .get() as { ref: string; n: number };
  assert.deepEqual({ ...oldest }, { ref: "older-10", n: 1 }, "the oldest went first: ten turns whole, then one entry");
  assert.equal((db.prepare("SELECT count(*) AS n FROM entries").get() as { n: number }).n, 3000, "no more than over");
  assert.equal(store.slice("turn", "newer", 0, 0)[0].text, "kept 0");
  store.close();
});

/** A `decide` call of a rule, or the call and kind `args` name. */
const decide = async (knowledge: Knowledge, agent: string, args: Record<string, unknown>) =>
  (await knowledge.actDecisions(agent, { do: "decide", kind: bounds.decide.ruleKind, ...args })) as Record<
    string,
    unknown
  >;

/** A project's decision the Supervisor `sup-<name>` records. */
const supSays = (knowledge: Knowledge, agent: string, args: Record<string, unknown>) =>
  decide(knowledge, agent, { scope: "project", ...args });

test("a seat records the decisions of the scopes its role records only, and of its own project only", async () => {
  const { knowledge } = district();
  const rule = { topic: "logs", statement: "Keep every log for a week." };
  for (const [agent, scope, why] of [
    ["hq-o", { scope: "project", project: "project" }, /not a project's/],
    ["sup-o", { scope: "room" }, /not the room's/],
    ["sup-o", { scope: "project", project: "other" }, /your own project, project/],
  ] as const)
    await assert.rejects(
      () => decide(knowledge, agent, { ...rule, ...scope }),
      why,
      `${agent} ${JSON.stringify(scope)}`,
    );
  assert.equal((await decide(knowledge, "sup-o", { ...rule, scope: "project" })).state, "active");
  knowledge.close();
});

test("a seat of a role that records no decisions is told so at decide and withdraw and pointed to `list`, which shows it those in force for it", async () => {
  const recorder = rolesWhere((traits) => traits.decides?.includes("project") === true && !traits.home)[0];
  const recordsNone = ROLES.filter(
    (role) => !traits(role).decides?.length && toolNamesOf(role).includes("seatwork_decisions"),
  );
  assert.ok(recordsNone.length > 0, "no role is given the decisions tool and records no decisions");
  for (const role of recordsNone) {
    const roleOf = (agent: string) => (agent === "recorder" ? recorder : role);
    const { knowledge } = district({ roleOf, decides: (agent) => traits(roleOf(agent)).decides ?? [] });
    await decide(knowledge, "recorder", { scope: "project", topic: "logs", statement: "Keep every log for a week." });
    for (const action of ["decide", "withdraw"])
      await assert.rejects(
        async () =>
          knowledge.actDecisions("seat", {
            do: action,
            scope: "project",
            topic: "logs",
            statement: "Keep every log for a day.",
            reason: "Logs fill the disk.",
          }),
        (error: Error) => error instanceof KnowledgeRefused && error.message.includes("`list`"),
        `${role} ${action}`,
      );
    const listed = (ask(knowledge, "seat", { do: "list" }).inForce as string[]).join("\n");
    if (traits(role).told?.includes("project")) assert.match(listed, /Keep every log for a week/, role);
    knowledge.close();
  }
});

test("a seat whose tools offered decisions before they were turned off is refused decide, withdraw and list in one plain fact, and what it recorded is kept for when they are on", async () => {
  const decisions: DecisionsPolicy = { ...DECISIONS };
  const { knowledge, project } = district({ decisions });
  await decide(knowledge, "sup-x", { topic: "logs", statement: "Keep every log for a week." });
  decisions.mode = "off";
  for (const args of [
    { do: "decide", kind: bounds.decide.ruleKind, topic: "logs", statement: "Keep every log for a day." },
    { do: "withdraw", kind: bounds.decide.ruleKind, topic: "logs" },
    { do: "list" },
  ])
    await assert.rejects(
      async () => knowledge.actDecisions("sup-x", args),
      (error: Error) => error instanceof KnowledgeRefused && /decisions are off in this room/.test(error.message),
      String(args.do),
    );
  assert.equal(knowledge.promptFor(project, "supervisor"), null);
  decisions.mode = "on";
  assert.match((ask(knowledge, "sup-x", { do: "list" }).inForce as string[]).join("\n"), /Keep every log for a week/);
  knowledge.close();
});

test("the app is shown a folder's decisions: its project's and the room's in force, and how many ended, those too when asked", async () => {
  const { knowledge, project } = district();
  await decide(knowledge, "hq-d", { scope: "room", topic: "push", statement: "Push through a pull request only." });
  await decide(knowledge, "hq-d", { scope: "room", topic: "push", statement: "Nothing is pushed without my word." });
  await decide(knowledge, "sup-d", { scope: "project", topic: "tables", statement: "Tables are out of scope for v1." });

  const shown = knowledge.decisionsAt(join(project, "src"), false);
  assert.equal(shown.project, project);
  assert.deepEqual(shown.inForce.map((one) => [one.scopeKey, one.topic, one.version]).sort(), [
    [`project:${project}`, "tables", 1],
    ["room", "push", 2],
  ]);
  assert.deepEqual(
    [shown.ended, shown.endedList.length],
    [1, 0],
    "the ended ones are counted, and listed only when asked",
  );
  const asked = knowledge.decisionsAt(project, true);
  assert.deepEqual(
    asked.endedList.map((one) => [one.topic, one.version, one.state]),
    [["push", 1, "superseded"]],
  );
  knowledge.close();
});

test("a closed decision is kept for the decisions' days, then goes; one in force stays", async () => {
  let now = new Date("2026-10-15T00:00:00.000Z");
  const { knowledge, decisionRows } = district({ now: () => now });
  const record = (args: Record<string, unknown>) =>
    decide(knowledge, "hq-r", { scope: "room", topic: "package manager", ...args });
  await record({ statement: "Use pnpm for every install." });
  await record({ topic: "line width", statement: "Wrap code at 120 columns." });
  await record({ do: "withdraw", topic: "line width", reason: "The owner dropped the rule." });
  now = new Date("2026-10-16T00:00:00.000Z");
  await record({ statement: "Use bun for every install." });
  const rows = () => decisionRows("SELECT topic, state FROM decisions ORDER BY id");
  now = new Date(Date.parse("2026-10-15T00:00:00.000Z") + (DECISIONS.keepDays + 1) * 86_400_000);
  knowledge.expireDecisions();
  assert.deepEqual(
    rows(),
    [
      { topic: "package-manager", state: "superseded" },
      { topic: "package-manager", state: "active" },
    ],
    "what closed on the first day went with the decisions' days, what closed later stayed",
  );
  now = new Date(Date.parse("2026-10-16T00:00:00.000Z") + (DECISIONS.keepDays + 1) * 86_400_000);
  knowledge.expireDecisions();
  assert.deepEqual(rows(), [{ topic: "package-manager", state: "active" }], "the one in force stays");
  knowledge.close();
});

test("seatwork_decisions tells a seat the most characters a decision's statement, a withdrawal's reason and a topic take, the bound the room holds them to (the real project: a Supervisor learned it from a refusal)", async () => {
  const { properties } = toolsOf(TOLD, { knowledge: true, decisions: true }).find(
    (tool) => tool.name === "seatwork_decisions",
  )!.inputSchema as {
    properties: Record<string, { description: string }>;
  };
  const most = (field: string) => {
    const said = /(\d+) characters at most/.exec(properties[field].description)?.[1];
    assert.ok(said, `${field}: ${properties[field].description}`);
    return Number(said);
  };
  const words = (length: number) => `Keep ${"x".repeat(length - "Keep ".length)}`;
  const { knowledge } = district();
  const statement = most("statement");
  await assert.rejects(
    () => decide(knowledge, "hq-b", { scope: "room", topic: "logs", statement: words(statement + 1) }),
    new RegExp(`statement: it is ${statement + 1} characters, past ${statement}: say it in one shorter sentence`),
  );
  assert.equal(
    (await decide(knowledge, "hq-b", { scope: "room", topic: "logs", statement: words(statement) })).state,
    "active",
  );
  const reason = most("reason");
  const withdraw = (why: string) =>
    decide(knowledge, "hq-b", { do: "withdraw", scope: "room", topic: "logs", reason: why });
  await assert.rejects(
    () => withdraw(words(reason + 1)),
    new RegExp(`reason: it is ${reason + 1} characters, past ${reason}`),
  );
  assert.equal((await withdraw(words(reason))).state, "withdrawn");
  const topic = most("topic");
  assert.equal(topicOf("a".repeat(topic + 1)), "a".repeat(topic));
  knowledge.close();
});

test("a decision is one line with no secret, in the words the deciding seat chose, read by no keyword; the prompt's block holds to its characters", () => {
  assert.equal(topicOf("  Package Manager! "), "package-manager");
  assert.equal(topicOf("đ"), null);
  for (const decided of [
    "Use pnpm for every install.",
    "Keep the error text `Không tìm thấy` as it is.",
    "Skip the e2e tests on CI until the vendor sandbox is back.",
    "dùng pnpm cho mọi lần cài",
  ])
    assert.equal(lintStatement(decided), null, decided);
  for (const [statement, why] of [
    ["Use the key sk-proj-aaaaaaaaaaaaaaaaaaaaaaaa for staging.", /holds a secret/],
  ] as const)
    assert.match(String(lintStatement(statement)), why, statement);
  const many = Array.from({ length: 200 }, (_, i) => ({
    id: i,
    scopeKey: "room",
    topic: `topic-${i}`,
    statement: `A decision about thing number ${i} that the room keeps.`,
    detailSize: 0,
    version: 1,
    createdAt: "2026-10-14T00:00:00.000Z",
  })) as never[];
  const block = promptBlock(many.slice(0, 1), many.slice(1), () => new Map())!.text;
  assert.ok(block.length <= settings.decisionsChars, `${block.length} characters`);
  assert.match(block, /Also in force, by topic: [^\n]*\.\n\d+ more: seatwork_decisions do=list\.$/);
  const tool = JSON.parse(readFileSync(join(__dirname, "..", "shared", "tools.json"), "utf8")).tools.seatwork_knowledge;
  assert.ok(JSON.stringify(tool).length <= 4000, "every seat reads the tool's text at every step");
});

test("a room's decision is read by HQ and a Supervisor, never a Lead or a Peer; a project's by the Lead too, and a Peer works from its Lead's brief (win215 F9, live240 F2)", async () => {
  const { knowledge, project } = district({
    roleOf: (agent) =>
      agent.startsWith("peer")
        ? UNAWARE
        : agent.startsWith("lead")
          ? BRIEFS
          : agent.startsWith("hq")
            ? ROOM_ROLE
            : WATCHER,
  });
  await decide(knowledge, "hq-w4", {
    scope: "room",
    topic: "supervisor reports",
    statement:
      "Paseo notifies HQ only when a Supervisor's first turn ends; its later reports go straight to the Owner.",
  });
  await supSays(knowledge, "sup-w4", { topic: "license", statement: "Keep the MIT license on every file." });
  const prompts = {
    peer: knowledge.promptFor(project, UNAWARE),
    lead: String(knowledge.promptFor(project, BRIEFS)),
    sup: String(knowledge.promptFor(project, WATCHER)),
    hq: String(knowledge.promptFor(project, ROOM_ROLE)),
  };
  assert.equal(prompts.peer, null, "a Peer read a decision beside its brief");
  assert.match(prompts.lead, /MIT/);
  assert.doesNotMatch(prompts.lead, /Supervisor/, "a Lead's prompt held the room's decision");
  assert.match(prompts.sup, /Supervisor[\s\S]*MIT|MIT[\s\S]*Supervisor/);
  assert.match(prompts.hq, /Supervisor/);
  const read = (ask(knowledge, "lead-w4", { do: "list" }).inForce as string[]).join("\n");
  assert.match(read, /license/);
  assert.doesNotMatch(read, /Supervisor/, "a Lead's read held the room's decisions");
  assert.match(
    (ask(knowledge, "sup-w4", { do: "list" }).inForce as string[]).join("\n"),
    /Supervisor[\s\S]*MIT|MIT[\s\S]*Supervisor/,
  );
  knowledge.close();
});

test("a store that cannot open costs the room's hook, a new seat and the mail nothing", () => {
  const { knowledge, lines, home } = district();
  const roomDir = (knowledge as unknown as { deps: { roomDir: string } }).deps.roomDir;
  mkdirSync(join(roomDir, ".."), { recursive: true });
  writeFileSync(roomDir, "not a folder");
  mkdirSync(join(home, "decisions", "decisions.db"), { recursive: true });
  assert.equal(
    knowledge.noticesFor("peer-n2", false, () => true),
    null,
  );
  assert.equal(knowledge.promptFor(join(roomDir, "..", "project"), TOLD), null);
  assert.equal(knowledge.appendix("peer-n2", mailConfig.deliveryChars), null);
  assert.ok(
    lines.some((line) => /knowledge: /.test(line)),
    "the failure is said",
  );
  knowledge.close();
});

test("a reader is given what it may read before any limit is taken", () => {
  const { knowledge } = district();
  for (let i = 0; i < 60; i += 1)
    knowledge.turnEnded(turn(`peer-other${i}`, [{ kind: "say", text: `the migration ${i} ran` }]));
  knowledge.turnEnded(turn("peer-me", [{ kind: "say", text: "my migration ran too" }]));
  assert.deepEqual(
    (ask(knowledge, "peer-me", { do: "search", q: "migration" }).hits as { agent: string }[]).map((hit) => hit.agent),
    ["peer-me"],
  );
  knowledge.close();
});

test("a prompt typed in the app is a person's words on any seat, a Peer's too; the room's mail never is, and a prompt with no mark is read as before", () => {
  const events: TurnEvent[] = [
    { kind: "prompt", text: "Outcome: parse hours" },
    { kind: "prompt", text: "rounding\n\nRound the hours down.", from: "room" },
    { kind: "prompt", text: "Also keep the minutes.", from: "person" },
    { kind: "prompt", text: "rounding\n\nKeep the seconds." },
  ];
  assert.deepEqual(
    entriesOf(events, true, true).map((entry) => entry.kind),
    ["prompt", "mail", "owner", "mail"],
  );
  assert.deepEqual(
    entriesOf(events, true).map((entry) => entry.kind),
    ["prompt", "mail", "owner", "owner"],
  );
});

test("a prompt the room opened a seat on is a brief wherever it stands, as is the first of a seat another opened that another agent sent or that bears no mark; a person's stays a person's there, and another plugin's is mail on any seat", () => {
  const kinds = (events: TurnEvent[], briefed: boolean, plain = false) =>
    entriesOf(events, briefed, plain).map((entry) => entry.kind);
  const from = (giver?: "room" | "person" | "agent" | "plugin"): TurnEvent => ({
    kind: "prompt",
    text: "Parse the hours.",
    ...(giver ? { from: giver } : {}),
  });
  const opens: TurnEvent = { kind: "prompt", text: "Parse the hours.", from: "room", opens: true };
  // the room's own seat has no seat above it, and a turn's earlier steps may be unread
  assert.deepEqual(kinds([from("person"), opens], false), ["owner", "prompt"]);
  assert.deepEqual(kinds([opens, from("person")], true, true), ["prompt", "owner"]);
  assert.deepEqual(kinds([from("agent"), from("agent"), from()], true), ["prompt", "mail", "owner"]);
  assert.deepEqual(kinds([from("agent")], false), ["mail"]);
  assert.deepEqual(kinds([from("person")], true), ["owner"]);
  assert.deepEqual(kinds([from("room")], true), ["mail"]);
  for (const plain of [false, true])
    assert.deepEqual(kinds([from("plugin"), from("plugin")], true, plain), ["mail", "mail"]);
});

test("a hit shows each paragraph of its entry that holds a word of any wording, whole and in the entry's order, up to the bound, and says how many more hold one", () => {
  const { knowledge } = district();
  const most = bounds.search.hitChars;
  /** A paragraph of `chars` characters as a hit shows it, its first word the one sought. */
  const long = (word: string, chars: number) => `${word} ${"x".repeat(chars - word.length - 3)}`;
  const say = (agent: string, lines: string[]) =>
    void knowledge.turnEnded(turn(agent, [{ kind: "say", text: lines.join("\n") }]));
  const hit = (agent: string, q: string, also: string[] = []) =>
    (ask(knowledge, agent, { do: "search", q, also }).hits as { text: string; more?: string }[])[0];
  say("peer-last", [...Array.from({ length: 40 }, (_, i) => `Step ${i} of the plan.`), "", "No downloads at all."]);
  assert.deepEqual(
    [hit("peer-last", "download").text, hit("peer-last", "download").more],
    ["…\nNo [downloads] at all.", undefined],
  );
  say("peer-many", ["Clone nothing.", "Read the page.", "No downloads.", "", "No clones either.", "Bye."]);
  assert.equal(
    hit("peer-many", "clone", ["downloading"]).text,
    "[Clone] nothing.\n…\nNo [downloads].\nNo [clones] either.\n…",
  );
  say("peer-full", [long("tokens", most - 100), long("tokens", 100), "tokens"]);
  const full = hit("peer-full", "tokens");
  assert.equal(full.text.replace(/\n…$/, "").replace("\n", "").length, most, "paragraphs that fill the bound were cut");
  assert.match(full.more!, /^1 more paragraph .*do=view/);
  say("peer-over", [long("parser", most + 1), "The parser stands.", long("parser", most)]);
  const over = hit("peer-over", "parser");
  assert.equal(over.text, "…\nThe [parser] stands.\n…", "a paragraph past the bound took the place of one that fits");
  assert.match(over.more!, /^2 more paragraphs /);
  say("peer-alone", [`${"y".repeat(3 * most)} reader ${"z".repeat(3 * most)}`]);
  const alone = hit("peer-alone", "reader");
  assert.ok(
    alone.text.includes("[reader]") && alone.text.length <= most + 2,
    "a long paragraph lost its word or bound",
  );
  assert.equal(alone.more, undefined);
  knowledge.close();
});

/** A Supervisor's turn of a minute from `at` in which `within` runs, holding a person's words and what the Supervisor said. */
const heldTurn = (knowledge: Knowledge, clock: { now: Date }, agent: string, at: string, words: string) => {
  clock.now = new Date(at);
  knowledge.turnStarted(agent);
  return async (within: () => unknown = () => {}) => {
    clock.now = new Date(Date.parse(at) + 30_000);
    await within();
    clock.now = new Date(Date.parse(at) + 60_000);
    knowledge.turnEnded(
      turn(
        agent,
        [
          { kind: "prompt", text: words, from: "person" },
          { kind: "say", text: `Noted: ${words}` },
        ],
        {
          turnId: at,
        },
      ),
    );
  };
};

test("a person's words in a turn that recorded a decision in force outlast the record's days, and that turn's other entries and every other turn go; they go at the first sweep after the last decision resting on them is replaced or withdrawn", async () => {
  const clock = { now: new Date("2026-06-01T00:00:00Z") };
  const { knowledge, project, rows } = district({ now: () => clock.now });
  const kept = () => rows(project, "SELECT text FROM entries ORDER BY id").map((row) => row.text);
  const at = (day: string) => heldTurn(knowledge, clock, "sup-1", `${day}T10:00:00.000Z`, `words of ${day}`);
  await at("2026-06-01")(async () => {
    await supSays(knowledge, "sup-1", { topic: "store", statement: "Use SQLite for the store." });
    await supSays(knowledge, "sup-1", { topic: "runner", statement: "Run the tests with vitest." });
  });
  // another seat's turn at that time, and a decision recorded in no turn the record holds, keep nothing
  const beside = heldTurn(knowledge, clock, "sup-2", "2026-06-01T10:00:10.000Z", "words beside");
  await beside();
  await at("2026-06-02")();
  clock.now = new Date("2026-06-02T12:00:00.000Z");
  await supSays(knowledge, "sup-1", { topic: "lint", statement: "Lint every change before it goes." });
  await at("2026-06-03")(() => supSays(knowledge, "sup-1", { topic: "docs", statement: "Write the docs in English." }));
  clock.now = new Date("2026-09-01T00:00:00Z");
  knowledge.expire([]);
  assert.deepEqual(kept(), ["words of 2026-06-01", "words of 2026-06-03"]);
  assert.equal(
    rows(project, "SELECT id FROM sources").length,
    2,
    "the emptied turn's source stayed, or a kept one went",
  );
  await supSays(knowledge, "sup-1", { topic: "store", statement: "Use one SQLite file a project." });
  await supSays(knowledge, "sup-1", { do: "withdraw", topic: "docs", reason: "The docs are done." });
  knowledge.expire([]);
  assert.deepEqual(kept(), ["words of 2026-06-01"], "one of a turn's two decisions still stands");
  await supSays(knowledge, "sup-1", { topic: "runner", statement: "Run the tests with node." });
  knowledge.expire([]);
  assert.deepEqual(kept(), []);
  assert.equal(rows(project, "SELECT id FROM sources").length, 0);
  knowledge.close();
});

test("past its entry cap a store spares a person's words a decision in force rests on, one of the room's or with decisions off since, and gives up the oldest of the rest; with the decisions unreadable it gives up nothing", async () => {
  const clock = { now: new Date("2026-06-01T00:00:00Z") };
  const decisions: DecisionsPolicy = { ...DECISIONS };
  const { knowledge, rows, record, lines, home } = district({
    now: () => clock.now,
    policy: { ...POLICY, maxEntries: 1000 },
    decisions,
  });
  await heldTurn(
    knowledge,
    clock,
    "hq-1",
    "2026-06-01T10:00:00.000Z",
    "push by request",
  )(() => decide(knowledge, "hq-1", { scope: "room", topic: "push", statement: "Push through a pull request only." }));
  const store = record(null);
  addTurns(store, "after", "2026-06-02T00:00:00.000Z", 1000, "w");
  store.close();
  decisions.mode = "off";
  clock.now = new Date("2026-06-20T00:00:00Z");
  const real = heldBy(knowledge).decisionStore!;
  const broken = () => {
    throw new Error("the disk is full");
  };
  Object.assign(real, { activeIn: broken });
  knowledge.expire([]);
  const count = () => rows(null, "SELECT count(*) AS n FROM entries")[0].n;
  assert.equal(count(), 1002, `entries went with the decisions unread in ${home}`);
  assert.ok(lines.some((line) => /not swept.*the disk is full/.test(line)));
  delete (real as unknown as { activeIn?: unknown }).activeIn;
  knowledge.expire([]);
  assert.equal(count(), 1000);
  assert.deepEqual(
    rows(null, "SELECT text FROM entries ORDER BY id LIMIT 2").map((row) => row.text),
    ["push by request", "w 1"],
  );
  knowledge.close();
});

test("the room's own notes in a prompt are never read as a person's words; a policy out of range turns the district off", () => {
  const prompt = "<knowledge>\n[knowledge] Your brief stands, kept at turn:lead:t1#0.\n</knowledge>\n\nplease ship it";
  assert.equal(withoutMail(prompt), "please ship it");
  assert.deepEqual(
    entriesOf(
      [{ kind: "prompt", text: "<knowledge>\n[knowledge] The mail threads you are in, newest first:\n</knowledge>" }],
      false,
    ),
    [],
  );
  const { knowledge, lines } = district({ policy: { ...POLICY, keepDays: 0 } });
  assert.throws(() => knowledge.actKnowledge("peer-v7", { do: "search", q: "x" }), /off in this room's policy/);
  assert.ok(lines.some((line) => /knowledge\.keepDays is out of range/.test(line)));
  knowledge.close();
});

test("the district is silent when the policy turns it off", () => {
  const { knowledge } = district({ policy: { ...POLICY, mode: "off" } });
  assert.equal(knowledge.turnEnded(turn("peer-e", [{ kind: "say", text: "hello" }])), false);
  assert.equal(knowledge.readMail(), 0);
  assert.throws(() => knowledge.actKnowledge("peer-e", { do: "search", q: "hello" }), /off in this room's policy/);
});

test("what a store holds still goes after keepDays where the district is off, the room's switch or a project's own, as whatever is kept has an end date", () => {
  for (const off of ["room", "project"] as const) {
    let now = new Date("2026-11-01T00:00:00Z");
    const policy: KnowledgePolicy = { ...POLICY };
    let own: "off" | undefined;
    const { knowledge } = district({ policy, now: () => now, own: () => (own ? { knowledge: { mode: own } } : {}) });
    knowledge.turnEnded(turn("peer-k", [{ kind: "say", text: "kept a while" }]));
    if (off === "room") policy.mode = "off";
    else own = "off";
    now = new Date("2027-06-01T00:00:00Z");
    assert.ok(knowledge.expire([]) > 0, `nothing went with the ${off}'s switch off`);
    knowledge.close();
  }
});

test("a record store of the layout before decisions and timelines moved to stores of their own keeps its record, its mail cursor and its own day counts, and nothing of theirs", () => {
  const dir = join(ROOM_HOME, "knowledge-before-split");
  const layout = join(ROOM_HOME, "knowledge-layout-16");
  for (const one of [dir, layout]) {
    rmSync(one, { recursive: true, force: true });
    mkdirSync(one, { recursive: true });
  }
  const version = (name: string) => Number(/^V(\d+)__/.exec(name)?.[1]);
  const scripts = readdirSync(join(SQL_DIR, "knowledge"));
  for (const name of scripts.filter((one) => version(one) <= 16))
    cpSync(join(SQL_DIR, "knowledge", name), join(layout, name));
  new Sqlite(join(dir, "knowledge.db"), { busyTimeoutMs: 1000, scripts: layout, name: "the old store" }).close();
  const old = new DatabaseSync(join(dir, "knowledge.db"));
  const at = "2026-11-20T00:00:00.000Z";
  const { lastInsertRowid } = old
    .prepare(
      `INSERT INTO sources (kind, ref, agent, role, task, started_at, ended_at, outcome, audience)
         VALUES ('turn', 'peer-o:t1', 'peer-o', 'peer', 'T-1', ?, ?, 'completed', 'peer-o')`,
    )
    .run(at, at);
  old
    .prepare("INSERT INTO entries (source_id, ordinal, kind, text, exit_code) VALUES (?, 0, 'say', ?, NULL)")
    .run(lastInsertRowid, "the widget parser streams");
  old
    .prepare(
      `INSERT INTO decisions (action, scope_key, topic, statement, version, state, recorded_by, reason, created_at)
         VALUES ('decide', 'room', 'push', 'Push through a pull request only.', 1, 'active', 'hq-1', '', ?)`,
    )
    .run(at);
  old
    .prepare(
      `INSERT INTO timeline_lines (at, seat, name, role, text, by_code, kind, tier)
         VALUES (?, 'lead-o', 'Lead', 'lead', 'The Lead streams the parser.', 0, 'line', 'store')`,
    )
    .run(at);
  old.exec("INSERT INTO cursors (name, last) VALUES ('mail', 7), ('timeline:facts', 3)");
  old.exec(
    `INSERT INTO tallies (day, name, n) VALUES ('${at.slice(0, 10)}', 'seat-compacted', 2), ('${at.slice(0, 10)}', 'decision-active', 1)`,
  );
  old.close();

  const store = new KnowledgeStore(dir, 1000);
  assert.deepEqual(
    store.laid,
    scripts
      .map(version)
      .filter((one) => one > 16)
      .sort((a, b) => a - b),
  );
  const db = dbOf(store);
  assert.deepEqual(
    db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'decisions%' OR name LIKE 'timeline_%'").all(),
    [],
    "no table or index of the decisions or the timeline is left",
  );
  assert.deepEqual(
    db
      .prepare("SELECT name, last FROM cursors")
      .all()
      .map((row) => ({ ...row })),
    [{ name: "mail", last: 7 }],
  );
  assert.equal(store.cursor("mail"), 7);
  assert.deepEqual(store.tallies("2000-01-01"), { "seat-compacted": 2 });
  assert.deepEqual(
    store.search('"widget"', {}, 10).hits.map((hit) => hit.text),
    ["the widget parser streams"],
    "the record and its search index stand",
  );
  store.close();
});

test("the entries of a kept turn are read in their order up to an ordinal, and where no record is kept none are, and no store is made", () => {
  const { knowledge, project } = district();
  assert.deepEqual(knowledge.entriesOfTurn(project, "peer-e:t1", 10), []);
  assert.equal(existsSync(join(project, "knowledge", "knowledge.db")), false, "a read made a store");
  const said = [
    { kind: "say", text: "first" },
    { kind: "say", text: "second" },
  ] as const;
  knowledge.turnEnded(turn("peer-e", [...said], { turnId: "t1" }));
  assert.deepEqual(knowledge.entriesOfTurn(project, "peer-e:t1", 10), [
    { ordinal: 0, ...said[0] },
    { ordinal: 1, ...said[1] },
  ]);
  assert.deepEqual(knowledge.entriesOfTurn(project, "peer-e:t1", 0), [{ ordinal: 0, ...said[0] }]);
  knowledge.close();
});

test("a query asks for the words that tell notes apart, and only words when every word is common", () => {
  assert.deepEqual(ftsQueries("Use the Postgres driver for the store, the Postgres one"), {
    all: '"Postgres" "driver" "store" "one"',
    any: '"Postgres" OR "driver" OR "store" OR "one"',
  });
  assert.deepEqual(ftsQueries("use the one"), { all: '"one"', any: '"one"' });
  assert.deepEqual(ftsQueries("to be or not"), { all: '"to" "be" "or" "not"', any: '"to" OR "be" OR "or" OR "not"' });
});

test("a search is kept with every hit it ranked, and what the seat reads in its next calls is kept beside it", () => {
  const { knowledge, project, rows } = district();
  knowledge.turnEnded(
    turn("peer-s", [
      { kind: "say", text: "The database is locked when two orders save at once." },
      { kind: "say", text: "The database lock is gone after busy_timeout." },
    ]),
  );
  const found = ask(knowledge, "peer-s", { do: "search", q: "database locked", also: ["database lock"], limit: 1 });
  assert.equal((found.hits as unknown[]).length, 1, "the seat is shown its limit");
  for (const args of [
    { do: "view", address: "turn:peer-s:turn-peer-s#1" },
    { do: "pack", task: "T-1" },
    { do: "pack", task: "T-1" },
    { do: "view", address: "turn:peer-s:turn-peer-s#0" },
  ])
    ask(knowledge, "peer-s", args);
  const [search] = rows(project, "SELECT seat, task, phrases, matched, hits, shown FROM searches");
  const hits = JSON.parse(String(search.hits)) as string[];
  assert.deepEqual(
    { ...search, hits: [...hits].sort() },
    {
      seat: "peer-s",
      task: "T-1",
      phrases: '["database locked","database lock"]',
      matched: '["all","all"]',
      hits: ["turn:peer-s:turn-peer-s#0", "turn:peer-s:turn-peer-s#1"],
      shown: 1,
    },
    "every ranked hit is kept, not only those shown",
  );
  assert.deepEqual(
    rows(project, "SELECT address, rank, how FROM search_opens"),
    [{ address: "turn:peer-s:turn-peer-s#1", rank: hits.indexOf("turn:peer-s:turn-peer-s#1"), how: "view" }],
    "a read three calls after the search is no longer counted for it",
  );
  knowledge.close();
});

test("searches go when their days are past, and what was opened goes with its search", () => {
  const { knowledge, project, rows, record } = district();
  const store = record(project);
  const id = store.logSearch({
    seat: "s",
    task: "T",
    phrases: ["a"],
    matched: ["all"],
    hits: ["turn:s:t#0"],
    shown: 1,
  });
  store.opened(id, "turn:s:t#0", 0, "view");
  store.tally("seat-compacted");
  assert.equal(store.expireMeasures(new Date(0)), 0, "what is within its days stays");
  assert.equal(store.expireMeasures(new Date(Date.now() + 2 * 86_400_000)), 1, "a search past its days goes");
  assert.deepEqual(rows(project, "SELECT count(*) AS n FROM search_opens"), [{ n: 0 }]);
  assert.deepEqual(store.tallies("2000-01-01"), {}, "and the day counts with them");
  store.opened(id, "turn:s:t#1", null, "view");
  assert.deepEqual(
    rows(project, "SELECT count(*) AS n FROM search_opens"),
    [{ n: 0 }],
    "nothing opens a search that is gone",
  );
  store.close();
  knowledge.close();
});

test("every statement the knowledge and decisions stores run uses an index, and every index of theirs serves one", async () => {
  const { knowledge, project, home, rows, decisionRows } = district({
    policy: POLICY,
    mail: [letter(1, "REJECT: x", "lead-1", "y", { to: ["peer-f"] }), letter(2, "ACCEPT: T-1", "lead-1", "Done.")],
  });
  knowledge.turnEnded(turn("peer-f", [{ kind: "say", text: "the login works" }], { opener: "lead" }));
  knowledge.readMail();
  for (const args of [
    { do: "search", q: "login", task: "T-1", agent: "peer-f", kinds: ["say"], since: "2026-01-01" },
    { do: "view", address: "turn:peer-f:turn-peer-f#0" },
    { do: "expand", address: "turn:peer-f:turn-peer-f#0" },
    { do: "pack", task: "T-1" },
  ])
    knowledge.actKnowledge("peer-f", args);
  await decide(knowledge, "hq-9", { scope: "room", topic: "push", statement: "Push through a pull request only." });
  await supSays(knowledge, "sup-9", { topic: "db", statement: "Use SQLite for the store." });
  await supSays(knowledge, "sup-9", { topic: "db", statement: "Use SQLite for the store, one file a project." });
  await supSays(knowledge, "sup-9", { do: "withdraw", topic: "db", reason: "The store goes soon." });
  await supSays(knowledge, "sup-9", { topic: "runner", statement: "Run the tests with vitest." });
  knowledge.decisionsAt(project, true);
  ask(knowledge, "sup-9", { do: "list" });
  knowledge.promptFor(project, TOLD);
  knowledge.tick();
  knowledge.expire(["sup-9"]);
  knowledge.expireDecisions();
  knowledge.reading();
  knowledge.forget("sup-9");
  knowledge.turnEnded(turn("peer-8", [{ kind: "prompt", text: "Fix the session refresh" }], { opener: "lead-9" }));
  knowledge.turnEnded(turn("peer-8", [eventOf({ type: "compaction", status: "completed" })!], { turnId: "c1" }));
  const held = heldBy(knowledge);
  const room = held.stores.get(join(home, "room"))!;
  const store = held.stores.get(join(project, "knowledge"))!;
  const book = held.decisionStore!;
  store.expire(new Date(), 0, ["sup-9"], []);
  store.expireMeasures(new Date());
  const roomScans = plansOf(room).filter(({ plan }) =>
    /\bSCAN (tallies|sources|entries|searches|search_opens|[se])\b(?! USING)/.test(plan),
  );
  assert.deepEqual(roomScans, []);
  const scans = plansOf(store).filter(({ plan }) =>
    /\bSCAN (sources|entries|cursors|searches|search_opens|[se])\b(?! USING)/.test(plan),
  );
  assert.deepEqual(scans, []);
  const bookScans = plansOf(book).filter(({ plan }) => /\bSCAN (decisions|tallies|d|up)\b(?! USING)/.test(plan));
  assert.deepEqual(bookScans, []);
  const planned = [...plansOf(room), ...plansOf(store)].map(({ plan }) => plan).join(" | ");
  const indexes = "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'";
  assert.deepEqual(
    rows(project, indexes).filter(({ name }) => !planned.includes(String(name))),
    [],
    "every index of the record serves a statement",
  );
  const bookPlanned = plansOf(book)
    .map(({ plan }) => plan)
    .join(" | ");
  assert.deepEqual(
    decisionRows(indexes).filter(({ name }) => !bookPlanned.includes(String(name))),
    [],
    "every index of the decisions serves a statement",
  );
  for (const [one, table] of [
    [store, "searches"],
    [store, "search_opens"],
  ] as const)
    assert.ok(
      plansOf(one).some(({ sql }) => sql.includes(`${table} `)),
      `${table} is read in this test`,
    );
  knowledge.close();
});

test("a prompt the app cut inside the room's mail keeps none of it as a person's words", () => {
  const mail = `<mail id="9" from="lead" subject="REVIEW: x" needs="nothing" thread="T-1">\n${"Use yarn. ".repeat(50)}\n</mail>`;
  for (const cut of [mail.length - 20, 3]) assert.equal(withoutMail(mail.slice(0, cut)), "");
  assert.equal(withoutMail(`${mail}\n\nuse pnpm\n\n${mail.slice(0, 40)}`), "use pnpm");
  assert.deepEqual(entriesOf([{ kind: "prompt", text: mail.slice(0, 300) }], false), []);
});

test("one scope holds a hundred decisions in force at most", async () => {
  const { knowledge } = district();
  const step = (i: number) => ({ scope: "room", topic: `step ${i}`, statement: `Run step number ${i} first.` });
  for (let n = 0; n < 100; n += 1) await decide(knowledge, "hq-cap", step(n));
  await assert.rejects(() => decide(knowledge, "hq-cap", step(100)), /100 decisions are in force for the room/);
  await decide(knowledge, "hq-cap", { ...step(5), statement: "Run step number 5 last." });
  knowledge.close();
});

test("a search that matches more than it ranks says it read the newest; a pack keeps a task's brief", () => {
  const { knowledge, project, record } = district();
  const store = record(project);
  store.add(sourceAt("peer-w:t0", "2026-10-01T00:00:00.000Z", "T-1", "peer-w"), [
    { ordinal: 0, kind: "prompt", text: "Brief: build the duration parser", exitCode: null },
    { ordinal: 1, kind: "say", text: "the zulu case is rare", exitCode: null },
  ]);
  store.add(sourceAt("peer-w:t1", "2026-10-02T00:00:00.000Z", "T-1", "peer-w"), says(20_001, "alpha step"));
  const common = ask(knowledge, "peer-w", { do: "search", q: "alpha" });
  assert.deepEqual((common.understood as { newest?: boolean }[])[0].newest, true);
  assert.match(String(common.note), /only the newest were read/);
  const rare = ask(knowledge, "peer-w", { do: "search", q: "zulu" });
  assert.equal((rare.hits as unknown[]).length, 1, "a rarer word is found however old");
  assert.equal(rare.note, undefined);
  assert.ok(
    store.ofTask("T-1", 2000).some((entry) => entry.kind === "prompt"),
    "the brief is in the pool however many entries came after it",
  );
  store.close();
  knowledge.close();
});

test("an entry cut from a long turn reads as gone, not as another seat's", () => {
  const { knowledge } = district();
  const long = Array.from({ length: RECORD_LIMITS.entries + 40 }, (_, i): TurnEvent => ({
    kind: "say",
    text: `step ${i}`,
  }));
  knowledge.turnEnded(turn("peer-x", long));
  assert.deepEqual(ask(knowledge, "peer-x", { do: "view", address: "turn:peer-x:turn-peer-x#70" }).expired, true);
  assert.throws(
    () => ask(knowledge, "peer-y", { do: "view", address: "turn:peer-x:turn-peer-x#0" }),
    /not yours to read/,
  );
  knowledge.close();
});

test("a pass takes at most forty thousand old entries, then leaves the rest for the next one", () => {
  const store = storeIn("pass");
  addTurns(store, "old", "2026-01-01T00:00:00.000Z", 41_000, "word");
  const db = dbOf(store);
  const cut = new Date("2026-06-01T00:00:00Z");
  assert.equal(store.expire(cut, Infinity, [], []), 40_000);
  assert.equal(store.expire(cut, Infinity, [], []), 1000);
  assert.equal(store.expire(cut, Infinity, [], []), 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM sources").get() as { n: number }).n, 0);
  store.close();
});

test("a search phrase and an address a seat sends are held to a size in the answer and the log", () => {
  const { knowledge, project, rows } = district();
  knowledge.turnEnded(turn("peer-z", [{ kind: "say", text: "the cache layer keeps stale entries" }]));
  const found = ask(knowledge, "peer-z", { do: "search", q: `cache ${"layer ".repeat(5000)}` });
  const phrase = (found.understood as { phrase: string }[])[0].phrase;
  assert.ok(phrase.length <= 4000 && phrase.startsWith("cache layer"), "the answer echoes what is read");
  const [search] = rows(project, "SELECT phrases FROM searches");
  assert.ok(String(search.phrases).length < 4100, "and the log keeps no more");
  ask(knowledge, "peer-z", { do: "view", address: `turn:${"x".repeat(10_000)}#0` });
  assert.deepEqual(rows(project, "SELECT address FROM search_opens"), [], "an address too long is no hit");
  knowledge.close();
});

test("a seat that replaces another is told where the old seat's record is read; with no turn kept, a seat told nothing of the room, or the district off, it is told nothing", async () => {
  const { knowledge } = district({ taskOf: () => "T-1" });
  assert.equal(knowledge.forSuccessor("lead-old"), null, "no turn kept");
  knowledge.turnEnded({
    ...turn("lead-old", [{ kind: "prompt", text: BRIEF }], { turnId: "o1", opener: "sup-1" }),
    role: "lead",
  });
  const text = knowledge.forSuccessor("lead-old")!.join("\n");
  assert.match(text, /^## The old seat's record/);
  assert.match(text, /seatwork_knowledge do=pack task=T-1/);
  assert.match(text, /do=search agent=lead-old/);
  assert.match(text, /brief is at turn:lead-old:o1#0/);
  assert.equal(knowledge.forSuccessor("lead-old", true), null, "a seat with no tool to read the record");
  knowledge.close();

  const off = district({ policy: { mode: "off", keepDays: 60 } });
  assert.equal(off.knowledge.forSuccessor("lead-old"), null);
  off.knowledge.close();
});

/** A district with a project decision in force and a seat that started on a brief, ready to be compacted. */
async function compactable() {
  const made = district({
    threadsOf: (agent) =>
      agent === "peer-c" ? ['- T-1: 2 mails, the last #4 "REVIEW: checkout" from your Lead.'] : [],
  });
  const { knowledge, project } = made;
  await decide(knowledge, "sup-1", {
    scope: "project",
    project: "project",
    topic: "package manager",
    statement: "Use pnpm for every install.",
  });
  assert.match(knowledge.promptFor(project, TOLD)!, /Use pnpm/);
  knowledge.turnEnded(turn("peer-c", [{ kind: "prompt", text: BRIEF }], { opener: "lead-c", turnId: "c1" }));
  return made;
}

const compactionTurn = (knowledge: Knowledge, id: string) =>
  knowledge.turnEnded(
    turn(
      "peer-c",
      [{ kind: "say", text: "Still on the checkout." }, eventOf({ type: "compaction", status: "completed" })!],
      {
        turnId: id,
      },
    ),
  );

const TOLD_AGAIN = [
  "[knowledge] Your brief stands, kept at turn:peer-c:c1#0: seatwork_knowledge do=view reads it.",
  "[knowledge] The mail threads you are in, newest first:",
  '- T-1: 2 mails, the last #4 "REVIEW: checkout" from your Lead.',
].join("\n");

test("a seat is told its brief and its threads again after every compaction, the second and third as the first, and never the decisions its prompt holds", async () => {
  const { knowledge, record } = await compactable();
  const told: string[] = [];
  for (const [round, id] of ["c2", "c3", "c4"].entries()) {
    assert.equal(
      knowledge.noticesFor("peer-c", false, () => true),
      null,
      `nothing to tell before compaction ${round + 1}`,
    );
    compactionTurn(knowledge, id);
    const again = knowledge.noticesFor("peer-c", false, () => true)!;
    told.push(again.text);
    again.told();
  }
  assert.equal(told[0], TOLD_AGAIN);
  assert.deepEqual(told.slice(1), [told[0], told[0]]);
  assert.equal(
    knowledge.noticesFor("peer-c", false, () => true),
    null,
  );
  const room = record(null);
  assert.equal(room.tallies("2000-01-01")["seat-compacted"], 3);
  room.close();
  knowledge.close();
});

test("of the knowledge notes a seat is owed, those its carrier had no room for are owed after it: a note left out is not marked told", async () => {
  const { knowledge } = await compactable();
  compactionTurn(knowledge, "c2");
  const whole = knowledge.noticesFor("peer-c", false, () => true)!;
  whole.unsent();
  const first = knowledge.noticesFor("peer-c", false, (text) => text.length < whole.text.length)!;
  first.told();
  const rest = knowledge.noticesFor("peer-c", false, () => true);
  assert.ok(rest, "a note its carrier left out was marked told");
  assert.equal(`${first.text}\n${rest.text}`, whole.text);
  knowledge.close();
});

test("a compaction while a notice is on its way: that notice proves nothing about the new context, so everything is told again", async () => {
  const { knowledge } = await compactable();
  compactionTurn(knowledge, "c2");
  const onItsWay = knowledge.noticesFor("peer-c", false, () => true)!;
  compactionTurn(knowledge, "c3");
  onItsWay.told();
  const again = knowledge.noticesFor("peer-c", false, () => true)!;
  assert.ok(again, "a notice made before a compaction marked the seat told after it");
  assert.equal(again.text, onItsWay.text);
  again.told();
  assert.equal(
    knowledge.noticesFor("peer-c", false, () => true),
    null,
  );
  knowledge.close();
});

test("a notice that arrives after a compaction does not stop the next one from being made, and one made after it is marked told as usual", async () => {
  const { knowledge } = await compactable();
  compactionTurn(knowledge, "c2");
  const first = knowledge.noticesFor("peer-c", false, () => true)!;
  compactionTurn(knowledge, "c3");
  // the compaction frees the seat to be told: the notice on its way is not waited for
  const second = knowledge.noticesFor("peer-c", false, () => true)!;
  assert.equal(second.text, first.text);
  first.told();
  assert.equal(
    knowledge.noticesFor("peer-c", false, () => true),
    null,
    "the second notice is still on its way",
  );
  second.told();
  assert.equal(
    knowledge.noticesFor("peer-c", false, () => true),
    null,
  );
  knowledge.close();
});

test("a notice the mail it was to ride with left out is made again at once, whole, and is told only once it goes", async () => {
  const { knowledge } = await compactable();
  compactionTurn(knowledge, "c2");
  const left = knowledge.appendix("peer-c", mailConfig.deliveryChars)!;
  assert.equal(knowledge.appendix("peer-c", mailConfig.deliveryChars), null, "a notice on its way was made twice");
  left.unsent();
  const again = knowledge.appendix("peer-c", mailConfig.deliveryChars)!;
  assert.ok(again, "a notice that did not go waits for the next delivery");
  assert.equal(again.text, left.text);
  again.told();
  assert.equal(knowledge.appendix("peer-c", mailConfig.deliveryChars), null);
  knowledge.close();
});

/** Says of the given sizes in characters, each opening with its place. */
const longTurn = (sizes: readonly number[]) =>
  sizes.map((size, i): TurnEvent => ({ kind: "say", text: `#${i} `.padEnd(size, "x") }));

test("view and expand hold one answer to a size, leaving out the entries farthest from the address and saying which", () => {
  const { knowledge } = district();
  knowledge.turnStarted("peer-w");
  knowledge.turnEnded(turn("peer-w", longTurn(Array(41).fill(1000))));
  const address = "turn:peer-w:turn-peer-w#20";
  const answer = ask(knowledge, "peer-w", { do: "expand", address, around: 20 }) as {
    entries: { address: string; text: string }[];
    cut?: { entries: number; note: string };
  };
  const ordinals = answer.entries.map((entry) => Number(entry.address.split("#")[1]));
  assert.deepEqual(
    ordinals,
    Array.from({ length: 30 }, (_, i) => i + 5),
    "the window nearest the address that fits, in order",
  );
  assert.ok(answer.entries.reduce((sum, entry) => sum + entry.text.length, 0) <= 30_000);
  assert.equal(answer.cut?.entries, 11);
  assert.match(answer.cut!.note, /5 before it \(#0 to #4\) and 6 after it \(#35 to #40\)/);
  assert.match(answer.cut!.note, /30000 characters/);
  assert.match(answer.cut!.note, /do=view[^.]*address[^.]*do=expand[^.]*smaller `around`/);

  const small = ask(knowledge, "peer-w", { do: "expand", address, around: 10 });
  assert.equal((small.entries as unknown[]).length, 21);
  assert.equal("cut" in small, false);
  knowledge.close();
});

test("an entry that alone is past the size is still answered whole when it is the one asked for", () => {
  const { knowledge } = district();
  knowledge.turnStarted("peer-w");
  knowledge.turnEnded(turn("peer-w", longTurn([20_000, 45_000, 20_000])));
  const answer = ask(knowledge, "peer-w", { do: "expand", address: "turn:peer-w:turn-peer-w#1", around: 1 }) as {
    entries: { address: string; text: string }[];
    cut?: { entries: number; note: string };
  };
  assert.deepEqual(
    answer.entries.map((entry) => entry.address),
    ["turn:peer-w:turn-peer-w#1"],
  );
  assert.equal(answer.entries[0].text.length, 45_000);
  assert.equal(answer.cut?.entries, 2);
  assert.match(answer.cut!.note, /1 before it \(#0\) and 1 after it \(#2\)/);
  knowledge.close();
});

test("with the record off, a compaction is still followed, whatever the seat's decisions switch says, as what a note gave it went with its context; nothing is kept or told again, and nothing is followed for a seat that knows nothing of the room", () => {
  const off: KnowledgePolicy = { ...POLICY, mode: "off" };
  const decisions: DecisionsPolicy = { ...DECISIONS };
  let role = TOLD;
  const { knowledge } = district({ policy: off, decisions, roleOf: () => role });
  const followed: string[] = [];
  knowledge.follow = { ...knowledge.follow, compacted: (agent) => followed.push(agent) };
  const compacting = (agent: string) =>
    knowledge.turnEnded(
      turn(agent, [{ kind: "say", text: "Still here." }, eventOf({ type: "compaction", status: "completed" })!]),
    );
  assert.equal(compacting("sup-c"), false, "the turn is not kept");
  assert.deepEqual(followed, ["sup-c"]);
  assert.equal(
    knowledge.noticesFor("sup-c", false, () => true),
    null,
    "nothing of the record is told again",
  );
  decisions.mode = "off";
  compacting("sup-d");
  decisions.mode = "on";
  role = UNAWARE;
  compacting("peer-u");
  assert.deepEqual(
    followed,
    ["sup-c", "sup-d"],
    "with the decisions off too, not for a seat that knows nothing of the room",
  );
  knowledge.close();
});

test("with the record's policy out of range, the decisions closed past their own days still go, the day counts with them, and their pages go back", async () => {
  let now = new Date("2026-10-15T00:00:00.000Z");
  const { knowledge, lines, decisionRows, decisionStore } = district({
    policy: { ...POLICY, keepDays: -1 },
    now: () => now,
  });
  await decide(knowledge, "hq-r", { scope: "room", topic: "line width", statement: "Wrap code at 120 columns." });
  await decide(knowledge, "hq-r", { do: "withdraw", scope: "room", topic: "line width", reason: "Dropped." });
  await decide(knowledge, "hq-r", { scope: "room", topic: "pm", statement: "Use pnpm for every install." });
  // enough day counts that their going frees whole pages
  const counts = decisionStore();
  for (let n = 0; n < 2000; n += 1) counts.tally(`decision-active-${n}-${"x".repeat(80)}`);
  knowledge.expire([]);
  assert.ok(lines.some((line) => /knowledge: off, the policy's knowledge\.keepDays is out of range/.test(line)));
  now = new Date(Date.parse("2026-10-15T00:00:00.000Z") + (DECISIONS.keepDays + 1) * 86_400_000);
  assert.ok(knowledge.expireDecisions() >= 2, "the closed decision and the day count went");
  assert.deepEqual(decisionRows("SELECT topic, state FROM decisions"), [{ topic: "pm", state: "active" }]);
  assert.deepEqual(counts.tallies("2000-01-01"), {});
  assert.deepEqual(decisionRows("PRAGMA freelist_count"), [{ freelist_count: 0 }], "freed pages go back");
  counts.close();
  knowledge.close();
});

test("with the room's decisions off and a project's on, a room seat lists that project's when it names it or asks for all, a Supervisor lists its project's, and the room's are in no answer or prompt", async () => {
  const decisions: DecisionsPolicy = { ...DECISIONS };
  const { knowledge, project } = district({
    policy: { ...POLICY, mode: "off" },
    decisions,
    own: () => ({ decisions: { mode: "on" } }),
    decides: (agent) => (agent.startsWith("hq") ? ["room", "project"] : agent.startsWith("sup") ? ["project"] : []),
  });
  await decide(knowledge, "hq-d", { scope: "room", topic: "push", statement: "Push through a pull request only." });
  await supSays(knowledge, "sup-d", { topic: "tables", statement: "Tables are out of scope for v1." });
  decisions.mode = "off";
  const listed = (agent: string, args: Record<string, unknown> = {}) =>
    (ask(knowledge, agent, { do: "list", ...args }).inForce as string[]).join("\n");
  for (const [agent, args] of [
    ["hq-d", { project: "project" }],
    ["hq-d", { all: true }],
    ["sup-d", {}],
  ] as const) {
    const answer = listed(agent, args);
    assert.match(answer, /Tables are out of scope/, `${agent} ${JSON.stringify(args)}`);
    assert.doesNotMatch(answer, /pull request/, `${agent} ${JSON.stringify(args)}`);
  }
  assert.throws(() => listed("hq-d"), /decisions are off in this room/, "the room's own list is off");
  assert.deepEqual(
    knowledge.decisionsAt(project, false).inForce.map((one) => one.topic),
    ["tables"],
    "the app shows the project's alone",
  );
  await assert.rejects(
    async () => decide(knowledge, "hq-d", { do: "withdraw", scope: "project", project: "project", topic: "logs" }),
    (error: KnowledgeRefused) =>
      /nothing is in force/.test(error.message) &&
      JSON.stringify(error.next?.args) === JSON.stringify({ do: "list", project }),
    "a room seat is pointed to that project's list",
  );
  assert.match(knowledge.promptFor(project, "supervisor")!, /Tables are out of scope/);
  assert.doesNotMatch(knowledge.promptFor(project, "supervisor")!, /pull request/);
  assert.equal(knowledge.promptFor(project, "hq"), null);
  knowledge.close();
});

test("the operator reads the day counts of each store where it runs, and opens none where it does not: the decisions with the record off, a project's own decisions or record with the room's off", async () => {
  const off = { ...POLICY, mode: "off" as const };
  const room = district({ policy: off });
  await decide(room.knowledge, "hq-o", {
    scope: "room",
    topic: "push",
    statement: "Push through a pull request only.",
  });
  const reading = room.knowledge.reading();
  assert.deepEqual([reading.on, reading.decisionsOn], [false, true]);
  assert.deepEqual(reading.lastDay, { "decision-active": 1 });
  assert.equal(existsSync(join(room.home, "room", "knowledge.db")), false, "the record off makes no store of it");
  const left = room.record(null);
  left.tally("seat-compacted");
  left.close();
  assert.deepEqual(room.knowledge.reading().lastDay, { "decision-active": 1 }, "a record that is off is not read");
  room.knowledge.close();

  const decisions: DecisionsPolicy = { ...DECISIONS };
  const decided = district({ policy: off, decisions, own: () => ({ decisions: { mode: "on" } }) });
  await supSays(decided.knowledge, "sup-o", { topic: "tables", statement: "Tables are out of scope for v1." });
  decisions.mode = "off";
  assert.deepEqual(decided.knowledge.reading().lastDay, { "decision-active": 1 }, "a project's own decisions count");
  decided.knowledge.close();

  const kept = district({
    policy: off,
    decisions: { ...DECISIONS, mode: "off" },
    own: () => ({ knowledge: { mode: "on" } }),
  });
  kept.knowledge.turnEnded(turn("peer-o", [eventOf({ type: "compaction", status: "completed" })!]));
  assert.deepEqual(kept.knowledge.reading().lastDay, { "seat-compacted": 1 }, "a project's own record counts");
  assert.equal(existsSync(join(kept.home, "room", "knowledge.db")), false, "the room's record off makes no store");
  assert.equal(existsSync(join(kept.home, "decisions", "decisions.db")), false, "nor do the decisions off");
  const book = kept.decisionStore();
  book.tally("decision-active");
  book.close();
  assert.deepEqual(kept.knowledge.reading().lastDay, { "seat-compacted": 1 }, "decisions that are off are not read");
  assert.deepEqual(
    storeStats().filter((store) => store.file.startsWith(join(kept.home, "decisions"))),
    [],
    "decisions that are off are not opened",
  );
  kept.knowledge.close();
});

test("the decisions store is made by the first decision recorded, never by a read or a refused call", async () => {
  const decisions: DecisionsPolicy = { ...DECISIONS, mode: "off" };
  const { knowledge, project, home } = district({ decisions });
  const file = join(home, "decisions", "decisions.db");
  const rule = { scope: "room", topic: "push", statement: "Push through a pull request only." };
  const withdraw = { do: "withdraw", scope: "room", topic: "push", reason: "The owner dropped the rule." };
  await assert.rejects(async () => decide(knowledge, "hq-m", rule), /decisions are off/);
  await assert.rejects(async () => decide(knowledge, "hq-m", withdraw), /decisions are off/);
  assert.equal(existsSync(file), false, "refused while the decisions are off");
  decisions.mode = "on";
  assert.equal(knowledge.promptFor(project, TOLD), null);
  assert.deepEqual(ask(knowledge, "sup-m", { do: "list" }).inForce, []);
  assert.deepEqual(knowledge.decisionsAt(project, true).inForce, []);
  await assert.rejects(async () => decide(knowledge, "hq-m", withdraw), /nothing is in force on push/);
  await assert.rejects(async () => decide(knowledge, "hq-m", { ...rule, statement: "Push." }), /statement:/);
  await assert.rejects(async () => decide(knowledge, "sup-m", rule), /you record a project's decisions/);
  assert.equal(existsSync(file), false, "read, listed and refused while they are on");
  await decide(knowledge, "hq-m", rule);
  assert.equal(existsSync(file), true, "the first decision makes it");
  knowledge.close();
  assert.deepEqual(
    storeStats().filter((store) => store.file.startsWith(home)),
    [],
    "a stopped district holds no store open",
  );
});

test("with the record off, a turn of a seat that knows the room is handed on unkept with the time its opening words came; a seat that knows nothing of the room is handed on with the turn's own time", () => {
  let now = new Date("2026-11-01T10:00:00.000Z");
  let role = TOLD;
  const { knowledge } = district({ policy: { ...POLICY, mode: "off" }, now: () => now, roleOf: () => role });
  const handed: [string, string][] = [];
  const end = (agent: string) =>
    knowledge.turnEnded(
      { ...turn(agent, [{ kind: "say", text: "Done." }]), startedAt: "2026-11-01T10:05:00.000Z" },
      undefined,
      (_ref, startedAt, endedAt) => handed.push([startedAt, endedAt]),
    );
  knowledge.turnStarted("lead-b");
  now = new Date("2026-11-01T10:10:00.000Z");
  end("lead-b");
  role = UNAWARE;
  knowledge.turnStarted("peer-b");
  end("peer-b");
  assert.deepEqual(handed, [
    ["2026-11-01T10:00:00.000Z", "2026-11-01T10:10:00.000Z"],
    ["2026-11-01T10:05:00.000Z", "2026-11-01T10:10:00.000Z"],
  ]);
  knowledge.close();
});

/** The detail a seat reads under a line of its prompt: a line end, then each line behind the block's own prefix. */
const laidAs = (detail: string) =>
  `\n${detail
    .split("\n")
    .map((line) => `  | ${line}`)
    .join("\n")}`;

test("a decision's detail is kept as its recorder wrote it but for its line ends and the white space at their ends, its size as a prompt lays it; one past the bound as laid, a control character, another line separator or a secret is refused before anything is trimmed away", async () => {
  const { knowledge, decisionRows } = district();
  const receipt = await supSays(knowledge, "sup-dt", {
    topic: "release steps",
    statement: "Every release follows the checklist in its detail.",
    detail: "Step one:  \r\n  - tag\tthe build \r\rStep two.\n\n \t",
  });
  const kept = "Step one:\n  - tag\tthe build\n\nStep two.";
  assert.deepEqual(String(receipt.detail).match(/\d+/g), [`${laidAs(kept).length}`]);
  assert.deepEqual(decisionRows("SELECT detail, detail_size FROM decisions"), [
    { detail: kept, detail_size: laidAs(kept).length },
  ]);
  const most = bounds.decide.detailChars;
  const oneLine = (size: number) => "d".repeat(size - laidAs("").length);
  await supSays(knowledge, "sup-dt", {
    topic: "longest",
    statement: "The longest detail fits whole.",
    detail: oneLine(most),
  });
  for (const [detail, why] of [
    [oneLine(most + 1), new RegExp(`\\b${most + 1}\\b[^]*\\b${most}\\b`)],
    [Array.from({ length: Math.ceil(most / 6) + 1 }, () => "x").join("\n"), new RegExp(`\\b${most}\\b`)],
    ["Tabs and line ends only.\u000b", /control character/],
    ["One line and another.", /line separator/],
    ["Deploy with sk-proj-aaaaaaaaaaaaaaaaaaaaaaaa only.", /holds a secret/],
  ] as const)
    await assert.rejects(
      () => supSays(knowledge, "sup-dt", { topic: "refused", statement: "A rule with a detail.", detail }),
      why,
    );
  knowledge.close();
});

test("a new version holds only the detail its call gave: one decided again without it has none, and its receipt says the version it replaced carried one", async () => {
  const { knowledge, decisionRows } = district();
  const rule = { topic: "review", statement: "Every change gets a review." };
  await supSays(knowledge, "sup-nv", { ...rule, detail: "Who reviews:\nany Lead of another family." });
  const again = await supSays(knowledge, "sup-nv", { ...rule, statement: "Every change gets two reviews." });
  assert.equal(again.detail, undefined);
  const size = laidAs("Who reviews:\nany Lead of another family.").length;
  assert.deepEqual(String(again.dropped).match(/\d+/g), ["1", `${size}`, "2"]);
  assert.deepEqual(decisionRows("SELECT version, state, detail_size FROM decisions ORDER BY id"), [
    { version: 1, state: "superseded", detail_size: size },
    { version: 2, state: "active", detail_size: 0 },
  ]);
  knowledge.close();
});

test("a decision without a detail is the line it was, with nothing laid under it, the prompt's block the lines alone; one with a detail is marked with its size and the call that reads it, and its detail is laid under it", async () => {
  const { knowledge, project } = district();
  await supSays(knowledge, "sup-bl", { topic: "logs", statement: "Keep every log for a week." });
  const day = new Date().toISOString().slice(0, 10);
  const plain = knowledge.blockFor(project, TOLD)!;
  assert.equal(plain.text, plain.lines);
  assert.deepEqual(plain.details, []);
  assert.equal(plain.text.split("\n").at(-1), `- [project] logs: Keep every log for a week. (since ${day}; v1)`);
  const detail = "Logs of a failed run:\nkept a month.";
  await supSays(knowledge, "sup-bl", {
    kind: bounds.decide.purposeKind,
    statement: "The parser reads every dialect.",
    detail,
  });
  const block = knowledge.blockFor(project, TOLD)!;
  const size = laidAs(detail).length;
  const line = `- [project] ${bounds.decide.purposeKind}: The parser reads every dialect. (since ${day}; v1; detail ${size} chars: do=read scope=project kind=${bounds.decide.purposeKind})`;
  assert.ok(block.lines.includes(`${line}\n`), block.lines);
  assert.ok(block.text.includes(`${line}${laidAs(detail)}\n`), block.text);
  assert.equal(block.text.length, block.lines.length + size);
  assert.deepEqual(
    block.details.map((one) => one.laid),
    [laidAs(detail)],
  );
  knowledge.close();
});

test("details are laid in the block's order, the project's purpose and done first, then the newest, each whole while it fits the details' bound, the first that does not fit ending them; one whose line is not among the whole lines is not laid", async () => {
  const { knowledge, project } = district();
  const sized = (size: number, mark: string) => mark.repeat(size - laidAs("").length);
  const rule = (topic: string, size: number) =>
    supSays(knowledge, "sup-px", { topic, statement: `The ${topic} rule holds.`, detail: sized(size, topic[0]) });
  const budget = settings.decisionDetailsChars;
  await rule("oldest", 60);
  await rule("small", budget / 8);
  await rule("long", bounds.decide.detailChars);
  await rule("newest", budget - bounds.decide.detailChars - 1000);
  await supSays(knowledge, "sup-px", {
    kind: bounds.decide.purposeKind,
    statement: "The parser reads dialects.",
    detail: sized(900, "p"),
  });
  const laid = () => knowledge.blockFor(project, TOLD)!.details.map((one) => one.decision.topic);
  assert.deepEqual(laid(), [bounds.decide.purposeTopic, "newest", "long"]);
  const text = knowledge.blockFor(project, TOLD)!.text;
  assert.ok(text.length <= settings.decisionsChars + budget, `${text.length} characters`);
  for (const topic of ["small", "oldest"]) assert.match(text, new RegExp(`topic=${topic}\\)(\n|$)`), topic);
  for (let at = 0; at < 12; at += 1)
    await supSays(knowledge, "sup-px", {
      topic: `filler ${at}`,
      statement: `${at} ${"f".repeat(bounds.decide.statementChars - 3)}`,
    });
  const after = knowledge.blockFor(project, TOLD)!;
  assert.deepEqual(
    after.details.map((one) => one.decision.topic),
    [bounds.decide.purposeTopic],
  );
  assert.match(after.lines, /Also in force, by topic: .*newest/);
  knowledge.close();
});

test("a block of the most decisions with the longest statements and details holds to its two bounds, each line's mark counted with its line", async () => {
  const { knowledge, project } = district();
  for (let at = 0; at < 100; at += 1)
    await supSays(knowledge, "sup-mx", {
      topic: `a rule of the many number ${at}`.padEnd(bounds.decide.topicChars, "x"),
      statement: `${at} ${"s".repeat(bounds.decide.statementChars - 3)}`,
      detail: "d".repeat(bounds.decide.detailChars - laidAs("").length),
    });
  const block = knowledge.blockFor(project, TOLD)!;
  assert.ok(block.lines.length <= settings.decisionsChars, `${block.lines.length} characters of lines`);
  assert.ok(block.lines.length > settings.decisionsChars * 0.75, "the lines fill their bound");
  assert.ok(
    block.text.length - block.lines.length <= settings.decisionDetailsChars,
    `${block.text.length - block.lines.length} characters of details`,
  );
  knowledge.close();
});

test("read gives one decision in force whole, of the scopes a seat lists: a Lead its project's, a Supervisor the room's and its project's, told the scope where both hold the topic, HQ the room's and a project's it names; any other is refused alike with list next, whether its topic is held elsewhere or nowhere", async () => {
  const roleOf = (agent: string) => (agent.startsWith("lead") ? BRIEFS : agent.startsWith("hq") ? ROOM_ROLE : TOLD);
  const { knowledge, project } = district({ roleOf });
  const detail = "Reviews come from another family.";
  await decide(knowledge, "hq-rd", {
    scope: "room",
    topic: "review",
    statement: "Every change gets a review.",
    detail,
  });
  await decide(knowledge, "hq-rd", { scope: "room", topic: "push", statement: "Push through a pull request only." });
  await supSays(knowledge, "sup-rd", {
    topic: "review",
    statement: "Every change of the parser gets two reviews.",
    detail: "From two families.",
  });
  const read = (agent: string, args: Record<string, unknown>) =>
    knowledge.actDecisions(agent, { do: "read", kind: bounds.decide.ruleKind, ...args }) as Record<string, unknown>;
  const refusal = (agent: string, args: Record<string, unknown>) => {
    try {
      read(agent, args);
    } catch (error) {
      if (error instanceof KnowledgeRefused) return { message: error.message, next: error.next };
      throw error;
    }
    assert.fail(`${agent} ${JSON.stringify(args)} was answered`);
  };
  const nowhere = refusal("lead-rd", { topic: "nowhere" });
  assert.deepEqual(nowhere.next, { tool: "seatwork_decisions", args: { do: "list" } });
  const refused = (agent: string, args: Record<string, unknown>) =>
    assert.deepEqual(refusal(agent, args), nowhere, `${agent} ${JSON.stringify(args)}`);
  assert.match(String(read("lead-rd", { topic: "review" }).line), /\[project\] review: Every change of the parser/);
  refused("lead-rd", { scope: "room", topic: "review" });
  refused("lead-rd", { scope: "room", topic: "push" });
  assert.throws(() => read("sup-rd", { topic: "review" }), /give `scope`/);
  const room = read("sup-rd", { scope: "room", topic: "review" });
  assert.deepEqual(
    [room.detail, /\[room\] review: .*do=read scope=room kind=rule topic=review\)$/.test(String(room.line))],
    [detail, true],
  );
  assert.equal(read("hq-rd", { topic: "review" }).detail, detail);
  refused("hq-rd", { scope: "project", topic: "review" });
  const named = read("hq-rd", { scope: "project", project: "project", topic: "review" });
  const listed = ask(knowledge, "hq-rd", { do: "list", project: "project" }).inForce as string[];
  assert.deepEqual(listed, [named.line]);
  assert.ok(String(named.line).startsWith("- [project] review: "), String(named.line));
  assert.ok(
    String(named.line).endsWith(`do=read scope=project project=${project} kind=rule topic=review)`),
    String(named.line),
  );
  assert.equal(named.detail, "From two families.");
  knowledge.close();
});

test("a seat of a project that passes `project` or `all` to list or read is answered from its own scopes alone, as where it passes neither: the room's scope stays a room seat's to name", async () => {
  const roleOf = (agent: string) => (agent.startsWith("lead") ? BRIEFS : agent.startsWith("hq") ? ROOM_ROLE : TOLD);
  const { knowledge } = district({ roleOf });
  await decide(knowledge, "hq-own", { scope: "room", topic: "push", statement: "Push through a pull request only." });
  await supSays(knowledge, "sup-own", { topic: "review", statement: "Every change of the parser gets two reviews." });
  const answer = (agent: string, args: Record<string, unknown>) => {
    try {
      const { now: _now, ...rest } = knowledge.actDecisions(agent, args) as Record<string, unknown>;
      return rest;
    } catch (error) {
      return error instanceof KnowledgeRefused ? { refused: error.message, next: error.next } : error;
    }
  };
  const read = { do: "read", kind: bounds.decide.ruleKind, topic: "push", scope: "room" };
  for (const agent of ["lead-own", "sup-own"])
    for (const passed of [{ project: "room" }, { project: "project" }, { all: true }]) {
      const said = `${agent} ${JSON.stringify(passed)}`;
      assert.deepEqual(answer(agent, { do: "list", ...passed }), answer(agent, { do: "list" }), said);
      assert.deepEqual(answer(agent, { ...read, ...passed }), answer(agent, read), said);
    }
  assert.deepEqual(
    (answer("lead-own", { do: "list" }) as { inForce: string[] }).inForce.map((line) => /^- \[(\w+)\]/.exec(line)?.[1]),
    ["project"],
  );
  assert.equal((answer("sup-own", { ...read, project: "room" }) as { refused?: string }).refused, undefined);
  knowledge.close();
});

test("a rule is read by the topic its line prints, as it is stored, even where the topic as a seat would write it again reads otherwise", async () => {
  const { knowledge } = district();
  const words = `${"a".repeat(bounds.decide.topicChars - 1)} b`;
  await supSays(knowledge, "sup-tp", { topic: words, statement: "A rule whose topic was cut.", detail: "Its detail." });
  const line = (ask(knowledge, "sup-tp", { do: "list" }).inForce as string[])[0];
  const topic = /topic=(\S+)\)$/.exec(line)![1];
  assert.ok(topic.endsWith("-"), topic);
  const read = knowledge.actDecisions("sup-tp", {
    do: "read",
    kind: bounds.decide.ruleKind,
    scope: "project",
    topic,
  }) as Record<string, unknown>;
  assert.equal(read.detail, "Its detail.");
  knowledge.close();
});

test("the app is shown a decision in force with its detail, and an ended one with its detail's size alone", async () => {
  const { knowledge, project } = district();
  const rule = { topic: "review", statement: "Every change gets a review.", detail: "From another family." };
  await supSays(knowledge, "sup-ap", rule);
  await supSays(knowledge, "sup-ap", { ...rule, detail: "From another family, by a Lead." });
  const shown = knowledge.decisionsAt(project, true);
  assert.deepEqual(
    shown.inForce.map((one) => [one.detail, one.detailSize]),
    [["From another family, by a Lead.", laidAs("From another family, by a Lead.").length]],
  );
  assert.deepEqual(
    shown.endedList.map((one) => [one.detail, one.detailSize]),
    [[undefined, laidAs("From another family.").length]],
  );
  knowledge.close();
});

test("a decisions store of the layout before details, with decisions in force, opened by this plugin keeps them in force as they read, then takes a replacement with a detail and a withdrawal", async () => {
  const { knowledge, project, home, decisionRows } = district();
  const layout = join(ROOM_HOME, "decisions-layout-1");
  rmSync(layout, { recursive: true, force: true });
  mkdirSync(layout, { recursive: true });
  cpSync(join(SQL_DIR, "decisions", "V1__layout.sql"), join(layout, "V1__layout.sql"));
  mkdirSync(join(home, "decisions"), { recursive: true });
  new Sqlite(join(home, "decisions", "decisions.db"), {
    busyTimeoutMs: 1000,
    scripts: layout,
    name: "the old store",
  }).close();
  const old = new DatabaseSync(join(home, "decisions", "decisions.db"));
  const at = "2026-12-01T00:00:00.000Z";
  for (const [scope, topic, statement] of [
    ["room", "push", "Push through a pull request only."],
    [`project:${project}`, "review", "Every change gets a review."],
  ])
    old
      .prepare(
        `INSERT INTO decisions (action, scope_key, topic, statement, version, state, recorded_by, reason, created_at)
           VALUES ('decide', ?, ?, ?, 1, 'active', 'hq-1', '', ?)`,
      )
      .run(scope, topic, statement, at);
  old.close();
  const lines = [
    "- [project] review: Every change gets a review. (since 2026-12-01; v1)",
    "- [room] push: Push through a pull request only. (since 2026-12-01; v1)",
  ];
  assert.deepEqual(ask(knowledge, "sup-v1", { do: "list" }).inForce, lines);
  assert.deepEqual(knowledge.blockFor(project, TOLD)!.text.split("\n").slice(-2), lines);
  await supSays(knowledge, "sup-v1", {
    topic: "review",
    statement: "Every change gets two reviews.",
    detail: "From two families.",
  });
  await decide(knowledge, "hq-v1", {
    do: "withdraw",
    scope: "room",
    topic: "push",
    reason: "The owner dropped the rule.",
  });
  assert.deepEqual(decisionRows("SELECT topic, version, state, detail, detail_size FROM decisions ORDER BY id"), [
    { topic: "push", version: 1, state: "withdrawn", detail: "", detail_size: 0 },
    { topic: "review", version: 1, state: "superseded", detail: "", detail_size: 0 },
    {
      topic: "review",
      version: 2,
      state: "active",
      detail: "From two families.",
      detail_size: laidAs("From two families.").length,
    },
    { topic: "push", version: 1, state: "applied", detail: "", detail_size: 0 },
  ]);
  assert.deepEqual(decisionRows("PRAGMA user_version"), [{ user_version: 2 }]);
  knowledge.close();
});
