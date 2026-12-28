import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { Operations, OperationsRefused, writePolicyKey } from "../server/operations/index";
import { DOWN, LOCKED, NO_CARDS, operationsAt } from "./support/operations";
import { districtOf, incidentOf } from "../server/operations/lines";
import { OperationsStore } from "../server/operations/store";
import { timed, Vitals } from "../server/operations/vitals";
import { KnowledgeStore } from "../server/knowledge/store";
import { TimelineStore } from "../server/timeline/store";
import { storeStats, type StoreStat } from "../server/sqlite";
import { plansOf } from "./support/plans";
import settings from "../shared/operations.json";

shipSql();
let homes = 0;

/** An operations district over its own folder, a policy object, a clock, a mailbox it can be read from, and the knowledge district's reading. */
function operations(operators: string[] = ["hq-1"]) {
  const reading = { entries: 2 };
  const rig = operationsAt(`operations-${(homes += 1)}`, {
    start: "2026-10-15T00:00:00.000Z",
    policy: { knowledge: { keepDays: 60 } },
    operators,
    deps: { readings: { knowledge: () => ({ entries: reading.entries }) } },
  });
  return { ...rig, reading };
}

const GROUNDS = {
  reason: "The knowledge record reached its cap before the week was out, three weeks in a row.",
  evidence: "knowledge reading: entries at the cap by Thursday in each of the last three weeks.",
};

/** The operator reads knowledge and its log in this turn, as a change needs. */
const readKnowledge = (ops: Operations) => {
  ops.act("hq-1", { do: "knowledge" });
  ops.act("hq-1", { do: "log", district: "knowledge" });
};

test("a log line is read for its district, and a line that reports no trouble opens no incident", () => {
  assert.equal(districtOf("knowledge: the turn peer-a:t1 was not kept: SQLITE_BUSY"), "knowledge");
  assert.equal(districtOf("the room's hook failed on a claude call: timeout"), "room");
  assert.equal(districtOf("sqlite: the mail store was slow 2 times in the last minute"), "sqlite");
  assert.equal(incidentOf("gc: deleted /tmp/a/b, a handoff older than 3 days"), null);
});

const LATE = (title: string, seconds: number) =>
  `room: its own seat could not be kept: Error: Paseo did not answer the start of "${title}" within ${seconds} seconds`;
const ONE_FAULT: [string, string][] = [
  [LATE("[Peer] parser fixed", 60), LATE("[Lead] build mdlinks as the mission says", 90)],
  [LATE("[HQ] the room's operator", 60), LATE("[peer:review] mdlinks v1: CLI, checker, tests (sw-2qu)", 60)],
  [
    'mail: delivery to "3f2504e0-4f89-11d3-9a0c-0305e82c3301" failed: refused',
    'mail: delivery to "9b2504e0-4f89-11d3-9a0c-0305e82c3302" failed: refused',
  ],
  [
    "work: the leases of /p could not be read: ENOENT: no such file or directory, open '/room/projects/p/work/leases.json'",
    "work: the leases of /q/r could not be read: ENOENT: no such file or directory, open '/room/projects/r/work/leases.json'",
  ],
  [
    'knowledge: the turn at "2026-10-14T09:00:00.123Z" was not kept: database is locked',
    'knowledge: the turn at "2026-10-15T23:59:59Z" was not kept: database is locked',
  ],
  [
    "mail: no ask was chosen for #12 after '3' tries: refused",
    "mail: no ask was chosen for #345 after '17' tries: refused",
  ],
  [
    `the room's hook failed on a claude call: Unexpected token 'o', "not json at all" is not valid JSON`,
    `the room's hook failed on a claude call: Unexpected token 'h', "half a body here" is not valid JSON`,
  ],
  [
    'skills: the project "/a" has its own "test-audit", rename one: failed',
    'skills: the project "/b" has its own "seat-law", rename one: failed',
  ],
];
const TWO_FAULTS: [string, string][] = [
  [`the room's hook failed on a codex call: "refused"`, `the room's hook failed on a codex call: "timeout"`],
  ["gc: could not delete it: 'EACCES'", "gc: could not delete it: 'EBUSY'"],
  ["mail: the store failed: `SQLITE_BUSY`", "mail: the store failed: `SQLITE_CORRUPT`"],
  [
    "the room's notice was not sent: Cannot read properties of undefined (reading 'map')",
    "the room's hook was not read: Cannot read properties of undefined (reading 'map')",
  ],
  [
    "work: the leases could not be read: Cannot read properties of undefined (reading 'map')",
    "work: the leases could not be read: Cannot read properties of undefined (reading 'filter')",
  ],
];

test("a quoted fault word stays in the incident key, while quoted seat titles, ids, paths, times, numbers and texts are made alike", () => {
  for (const [a, b] of ONE_FAULT) {
    assert.notEqual(incidentOf(a), null, a);
    assert.equal(incidentOf(a), incidentOf(b), `${a} / ${b}`);
  }
  for (const [a, b] of TWO_FAULTS) {
    assert.notEqual(incidentOf(a), null, a);
    assert.notEqual(incidentOf(a), incidentOf(b), `${a} / ${b}`);
  }
});

test("incidents reach the operator in one mail at most every few minutes, again only when seen since and after an hour", async () => {
  const { ops, mailed, echoed, at } = operations();
  ops.log(LOCKED(1));
  ops.log(LOCKED(2));
  ops.log("gc: deleted /tmp/a/b, a handoff older than 3 days");
  assert.equal(echoed.length, 3, "every line still reaches the app's log");
  await ops.tick();
  assert.equal(mailed.length, 1);
  assert.match(mailed[0].subject, /^INCIDENT: 1 in knowledge$/);
  assert.match(mailed[0].body, /#1 \[knowledge\] .*was not kept: database is locked \(2x, 2 in the last hour/);
  at("2026-10-15T00:20:00.000Z");
  ops.log(LOCKED(3));
  await ops.tick();
  assert.equal(mailed.length, 1, "seen again within the hour: not told again yet");
  at("2026-10-15T01:20:00.000Z");
  await ops.tick();
  assert.equal(mailed.length, 2);
  assert.match(mailed[1].body, /\(3x/);
  at("2026-10-15T03:00:00.000Z");
  await ops.tick();
  assert.equal(mailed.length, 2, "not seen since: told once is enough");
  ops.close();
});

test("an acknowledged incident is told again only when it comes twice as often; a snoozed one when its hours are up", async () => {
  const { ops, mailed, at } = operations();
  ops.log(LOCKED(1));
  await ops.tick();
  ops.act("hq-1", { do: "ack", id: 1, note: "Known: the backup job locks the store each night for a minute." });
  at("2026-10-15T01:30:00.000Z");
  ops.log(LOCKED(2));
  await ops.tick();
  assert.equal(mailed.length, 1, "as often as when it was acknowledged: not told");
  for (let i = 3; i < 6; i += 1) ops.log(LOCKED(i));
  at("2026-10-15T01:50:00.000Z");
  await ops.tick();
  assert.equal(mailed.length, 2, "four in the hour against one when acknowledged: told again");
  assert.match(mailed[1].body, /4 in the last hour[^\n]*, acknowledged: Known/, "it says what it was acknowledged for");
  assert.doesNotMatch(
    (ops.act("hq-1", { do: "incidents" }).incidents as string[])[0],
    /acknowledged/,
    "told again, it is open",
  );
  assert.throws(
    () => ops.act("hq-1", { do: "snooze", id: 1, hours: 100, note: "Waiting for the fix to ship." }),
    /at most 72/,
  );
  ops.act("hq-1", { do: "snooze", id: 1, hours: 2, note: "Waiting for the fix to ship tonight." });
  at("2026-10-15T03:00:00.000Z");
  ops.log(LOCKED(6));
  await ops.tick();
  assert.equal(mailed.length, 2, "snoozed: not told");
  at("2026-10-15T04:10:00.000Z");
  await ops.tick();
  assert.equal(mailed.length, 3, "its hours are up and it was seen meanwhile");
  ops.close();
});

test("a resolved incident seen again opens as back and is told at once", async () => {
  const { ops, mailed, at } = operations();
  ops.log(LOCKED(1));
  await ops.tick();
  assert.throws(() => ops.act("hq-1", { do: "resolve", id: 1, note: "ok" }), /note \(the cause\): say it/);
  ops.act("hq-1", { do: "resolve", id: 1, note: "The knowledge store's busy timeout was raised to five seconds." });
  at("2026-10-15T00:20:00.000Z");
  ops.log(LOCKED(2));
  await ops.tick();
  assert.equal(mailed.length, 2);
  assert.match(mailed[1].body, /#1 .*, back after it was resolved/);
  assert.throws(() => ops.act("hq-1", { do: "ack", id: 99, note: "No such incident at all." }), /no incident #99/);
  ops.close();
});

test("with no operator nothing is mailed and nothing is lost; a day with nothing the operator can act on sends no digest, and a day with an open trace sends one", async () => {
  const none = operations([]);
  none.ops.log("mail: delivery to x failed: refused");
  await none.ops.tick();
  assert.equal(none.mailed.length, 0);
  none.ops.close();
  const { ops, mailed, at } = operations();
  const digests = () => mailed.filter((one) => one.subject.startsWith("DIGEST"));
  await ops.tick();
  at("2026-10-16T00:00:00.000Z");
  await ops.tick();
  assert.deepEqual(mailed, [], "a day of nothing sent a digest");
  ops.log(DOWN);
  await ops.tick();
  ops.act("hq-1", { do: "ack", id: 1, note: "The relay restarts each night." });
  at("2026-10-17T00:00:00.000Z");
  await ops.tick();
  assert.deepEqual(digests(), [], "an incident the operator settled sent a digest");
  ops.act("hq-1", { do: "trace", incident: 1, hypothesis: "The relay drops its sockets at its nightly restart." });
  at("2026-10-17T12:00:00.000Z");
  await ops.tick();
  assert.deepEqual(digests(), [], "a trace opened sent a digest before its day");
  at("2026-10-18T00:00:00.000Z");
  await ops.tick();
  assert.deepEqual(
    digests().map((one) => one.subject),
    ["DIGEST: the room in the last day"],
  );
  assert.match(digests()[0].body, /knowledge: \{"entries":2\}/);
  assert.match(digests()[0].body, /Open traces: #1 The relay drops its sockets/);
  ops.close();
});

test("the digest's day counts from the last one sent, kept across a restart: a restart inside the day neither sends one more nor puts the next one off", async () => {
  const name = "operations-digest-restart";
  const policy = { knowledge: { keepDays: 60 } };
  const first = operationsAt(name, { start: "2026-10-15T00:00:00.000Z", policy });
  first.ops.log(DOWN);
  first.ops.act("hq-1", {
    do: "trace",
    incident: 1,
    hypothesis: "The relay drops its sockets at its nightly restart.",
  });
  first.at("2026-10-16T00:00:00.000Z");
  await first.ops.tick();
  first.ops.close();
  const restart = (start: string) => operationsAt(name, { start, policy, dir: first.dir });
  const soon = restart("2026-10-16T01:00:00.000Z");
  await soon.ops.tick();
  soon.ops.close();
  const later = restart("2026-10-16T12:00:00.000Z");
  await later.ops.tick();
  later.at("2026-10-17T00:01:00.000Z");
  await later.ops.tick();
  later.ops.close();
  assert.deepEqual(
    [first, soon, later].map((rig) => rig.mailed.filter((one) => one.subject.startsWith("DIGEST")).length),
    [1, 0, 1],
  );
});

test("a tune rests on a reading and the log of its district in the same turn, stays in range, and can be reverted while nothing changed it since", () => {
  const { ops, policy, persisted } = operations();
  const tune = { do: "tune", path: "knowledge.maxEntries", value: 50_000, ...GROUNDS };
  /** A refusal that names the read the operator must make first. */
  const readFirst = (args: object) => (error: unknown) => {
    assert.ok(error instanceof OperationsRefused);
    assert.deepEqual(error.next, { tool: "seatwork_room", args });
    return true;
  };
  assert.throws(() => ops.act("hq-1", tune), readFirst({ do: "knowledge" }));
  ops.act("hq-1", { do: "knowledge" });
  assert.throws(() => ops.act("hq-1", tune), readFirst({ do: "log", district: "knowledge" }));
  ops.act("hq-1", { do: "log", district: "knowledge" });
  assert.throws(() => ops.act("hq-1", { ...tune, value: 50 }), /from 10000 to 2000000/);
  assert.throws(() => ops.act("hq-1", { ...tune, path: "hook.mode" }), /not one the room tunes on its own/);
  const done = ops.act("hq-1", tune);
  assert.deepEqual(policy.knowledge, { keepDays: 60, maxEntries: 50_000 });
  assert.deepEqual(persisted, [["knowledge.maxEntries", 50_000]]);
  assert.match(String(done.line), /knowledge\.maxEntries: unset -> 50000/);
  assert.equal(done.baseline, '{"entries":2}', "the district's reading is kept with the change");
  ops.turnStarted("hq-1");
  assert.throws(() => ops.act("hq-1", { do: "revert", id: done.id, ...GROUNDS }), /read knowledge in this turn first/);
  ops.act("hq-1", { do: "knowledge" });
  ops.act("hq-1", { do: "revert", id: done.id, ...GROUNDS });
  assert.equal((policy.knowledge as Record<string, unknown>).maxEntries, undefined);
  assert.deepEqual(persisted.at(-1), ["knowledge.maxEntries", undefined]);
  assert.throws(() => ops.act("hq-1", { do: "revert", id: done.id, ...GROUNDS }), /changed again after #1/);
  assert.throws(() => ops.act("hq-1", { do: "nothing" }), OperationsRefused);
  assert.match((ops.act("hq-1", { do: "policy" }).changes as string[])[0], /reverts #1/);
  ops.close();
});

test("the digest weighs each change still standing against its baseline; a key reverted twice needs evidence that answers why", async () => {
  const { ops, mailed, at, reading } = operations();
  readKnowledge(ops);
  const tune = { do: "tune", path: "knowledge.keepDays", ...GROUNDS };
  for (const value of [50, 40]) {
    const done = ops.act("hq-1", { ...tune, value });
    ops.act("hq-1", { do: "revert", id: done.id, ...GROUNDS });
  }
  assert.throws(() => ops.act("hq-1", { ...tune, value: 30 }), /reverted 2 times in 30 days: #\d+ .*revisit true/);
  ops.act("hq-1", { ...tune, value: 30, revisit: true });
  reading.entries = 9;
  at("2026-10-16T00:00:00.000Z");
  await ops.tick();
  assert.match(
    mailed.at(-1)!.body,
    /knowledge\.keepDays: 60 -> 30[^\n]*\n {2}then: \{"entries":2\}\n {2}now: \{"entries":9\}/,
  );
  ops.close();
});

test("a trace keeps its hypothesis and what it learned; after three undone changes it sends the operator to its Owner", () => {
  const { ops } = operations();
  ops.log(LOCKED(1));
  const opened = ops.act("hq-1", {
    do: "trace",
    incident: 1,
    hypothesis: "The record writes while the mail reader holds the lock.",
  });
  ops.act("hq-1", {
    do: "trace",
    id: opened.id,
    kind: "evidence",
    text: "The log shows the lock at each minute's pass.",
  });
  ops.act("hq-1", {
    do: "trace",
    id: opened.id,
    kind: "hypothesis",
    text: "The minute's pass and the GC run at the same moment.",
  });
  readKnowledge(ops);
  for (const value of [50, 40, 30]) {
    const done = ops.act("hq-1", {
      do: "tune",
      path: "knowledge.keepDays",
      value,
      trace: opened.id,
      revisit: true,
      ...GROUNDS,
    });
    ops.act("hq-1", { do: "revert", id: done.id, ...GROUNDS });
  }
  const [trace] = ops.act("hq-1", { do: "traces" }).traces as Record<string, unknown>[];
  assert.equal(trace.hypothesis, "The minute's pass and the GC run at the same moment.");
  assert.deepEqual(trace.notes, [
    "evidence: The log shows the lock at each minute's pass.",
    "hypothesis: The minute's pass and the GC run at the same moment.",
  ]);
  assert.equal(trace.undone, 3);
  assert.match(String(trace.next), /Write your Owner the trace/);
  assert.throws(
    () =>
      ops.act("hq-1", {
        do: "tune",
        path: "knowledge.keepDays",
        value: 20,
        trace: opened.id,
        revisit: true,
        ...GROUNDS,
      }),
    /write your Owner the trace instead/,
  );
  ops.act("hq-1", { do: "close", id: opened.id, conclusion: "The fault is in the code; the trace went to the Owner." });
  assert.deepEqual(ops.act("hq-1", { do: "traces" }).traces, []);
  assert.throws(
    () => ops.act("hq-1", { do: "close", id: opened.id, conclusion: "Closing it a second time." }),
    /is closed/,
  );
  ops.close();
});

test("an open trace nobody touched for three days is closed by the room with its reason, then goes like a closed one; a noted or tuned trace stays", () => {
  const { ops, dir, at } = operations();
  const open = (hypothesis: string) => ops.act("hq-1", { do: "trace", hypothesis }).id as number;
  at("2026-10-15T00:00:00.000Z");
  const idle = open("Nobody looked at this hypothesis after it was written.");
  const noted = open("A hypothesis that gets a note two days in.");
  const tuned = open("A hypothesis that a change is made for two days in.");
  at("2026-10-17T00:00:00.000Z");
  ops.act("hq-1", { do: "trace", id: noted, kind: "evidence", text: "The log shows the lock at each minute's pass." });
  readKnowledge(ops);
  ops.act("hq-1", { do: "tune", path: "knowledge.keepDays", value: 50, trace: tuned, ...GROUNDS });

  at("2026-10-18T01:00:00.000Z");
  ops.expire();
  const openIds = () => (ops.act("hq-1", { do: "traces" }).traces as { id: number }[]).map((one) => one.id);
  assert.deepEqual(openIds(), [noted, tuned]);
  assert.throws(() => ops.act("hq-1", { do: "close", id: idle, conclusion: "Closing it a second time." }), /is closed/);
  const file = new DatabaseSync(join(dir, "operations.db"), { readOnly: true });
  const left = file.prepare("SELECT conclusion FROM traces WHERE id = ?").get(idle) as { conclusion: string };
  file.close();
  assert.match(left.conclusion, /Left open for 3 days with no note and no change/);

  // a month on, the room's closed trace is gone as any closed one; the two touched ones have gone idle in their turn
  at("2026-11-18T00:00:00.000Z");
  ops.expire();
  assert.deepEqual(openIds(), []);
  assert.throws(
    () => ops.act("hq-1", { do: "trace", id: idle, kind: "evidence", text: "Looking at it after it went." }),
    new RegExp(`no trace #${idle} is open`),
  );
  ops.close();
});

test("the room keeps its log a month, while an incident not seen for three days goes: seen again after four, a resolved one is a new incident, not one back", () => {
  const { ops, dir, at } = operations();
  const held = () => {
    const store = new OperationsStore(dir, 1000);
    const lines = store.lines({}, 100).map((one) => one.line);
    const incidents = store.incidents("2000-01-01", 10).map((one) => [one.state, one.back, one.count]);
    store.close();
    return { lines, incidents };
  };
  ops.log(LOCKED(1));
  ops.log("gc: deleted /tmp/a/b, a handoff older than 3 days");
  ops.act("hq-1", { do: "resolve", id: 1, note: "The knowledge store's busy timeout was raised to five seconds." });
  at("2026-10-19T01:00:00.000Z");
  ops.expire();
  ops.log(LOCKED(2));
  assert.deepEqual(
    held().incidents,
    [["open", false, 1]],
    "a fix that held past the incident's days came back as a return",
  );
  at("2026-10-25T00:00:00.000Z");
  ops.expire();
  assert.equal(held().lines.length, 3, "a line ten days old is still in the log");
  at("2026-11-15T01:00:00.000Z");
  ops.expire();
  assert.deepEqual(held().lines, [LOCKED(2)], "past a month the first day's lines went, the later one stays");
  ops.close();
});

test("the operator reads the incidents of three days at most, though the log keeps a month", () => {
  const { ops, at } = operations();
  ops.log(LOCKED(1));
  at("2026-10-19T00:00:00.000Z");
  ops.log(DOWN);
  const read = ops.act("hq-1", { do: "incidents", days: 30 });
  assert.equal(read.days, 3);
  assert.equal((read.incidents as string[]).length, 1, "an incident last seen four days ago is past the window");
  ops.close();
});

test("reading the open traces costs the same statements however many are open, and shows each its newest twelve notes", () => {
  const calls = (dir: string) => storeStats().find((one) => one.file === join(dir, "operations.db"))!.calls;
  const measure = (traces: number) => {
    const { ops, dir } = operations();
    for (let i = 0; i < traces; i += 1) {
      const id = ops.act("hq-1", { do: "trace", hypothesis: `Hypothesis number ${i} of the same incident.` }).id;
      for (let note = 1; note <= 14; note += 1)
        ops.act("hq-1", { do: "trace", id, kind: "evidence", text: `Evidence ${note} of trace number ${i}.` });
    }
    const before = calls(dir);
    const listed = ops.act("hq-1", { do: "traces" }).traces as { notes: string[] }[];
    const used = calls(dir) - before;
    ops.close();
    return { listed, used };
  };
  const few = measure(2);
  const many = measure(30);
  assert.deepEqual([few.listed.length, many.listed.length], [2, 30]);
  assert.equal(many.used, few.used);
  for (const [i, one] of many.listed.entries()) {
    assert.equal(one.notes.length, 12);
    assert.deepEqual(
      [one.notes[0], one.notes.at(-1)],
      [`evidence: Evidence 3 of trace number ${i}.`, `evidence: Evidence 14 of trace number ${i}.`],
    );
  }
});

test("the log keeps its days and its size; incidents not seen within the days and old closed traces go", () => {
  const dir = join(ROOM_HOME, "operations-expire");
  rmSync(dir, { recursive: true, force: true });
  let now = new Date("2026-10-01T00:00:00.000Z");
  const store = new OperationsStore(dir, 1000, () => now);
  store.record("mail", "mail: delivery to x failed", "mail|old");
  const trace = store.openTrace("hq-1", null, "An old hypothesis that was settled.");
  store.closeTrace(trace.id, "Settled long ago.");
  now = new Date("2026-10-10T00:00:00.000Z");
  for (let i = 0; i < 8; i += 1) store.record("gc", `gc: deleted ${i}`, null);
  assert.equal(
    store.expire({
      log: new Date("2026-10-05T00:00:00.000Z"),
      most: 5,
      incidents: new Date("2026-10-05T00:00:00.000Z"),
      traces: new Date("2026-10-05T00:00:00.000Z"),
    }),
    1 + 3 + 1 + 1,
  );
  assert.deepEqual(
    store.lines({}, 10).map((one) => one.line),
    ["gc: deleted 7", "gc: deleted 6", "gc: deleted 5", "gc: deleted 4", "gc: deleted 3"],
  );
  assert.deepEqual(store.incidents("2000-01-01", 10), []);
  assert.equal(store.trace(trace.id), null);
  assert.deepEqual(store.lines({ district: "gc", words: "DELETED 7" }, 10).length, 1);
  store.close();
});

test("a log line is kept a month after the incident it named went: no line points at an incident that is gone, so one that takes its id is tied to its own lines only", () => {
  const dir = join(ROOM_HOME, "operations-untie");
  rmSync(dir, { recursive: true, force: true });
  let now = new Date("2026-10-01T00:00:00.000Z");
  const store = new OperationsStore(dir, 1000, () => now);
  store.record("mail", "mail: delivery to x failed", "mail|x");
  store.record("knowledge", "knowledge: database is locked", "knowledge|locked");
  now = new Date("2026-10-10T00:00:00.000Z");
  store.expire({
    log: new Date("2026-09-10T00:00:00.000Z"),
    most: 1000,
    incidents: new Date("2026-10-05T00:00:00.000Z"),
    traces: new Date("2026-09-10T00:00:00.000Z"),
  });
  assert.equal(store.lines({}, 10).length, 2, "the lines stay");
  store.record("gc", "gc: the pass failed", "gc|failed");
  const [fresh] = store.incidents("2000-01-01", 10);
  store.close();
  const file = new DatabaseSync(join(dir, "operations.db"), { readOnly: true });
  const count = (sql: string, ...params: number[]) => (file.prepare(sql).get(...params) as { n: number }).n;
  const orphans = count(
    "SELECT count(*) AS n FROM log WHERE incident IS NOT NULL AND incident NOT IN (SELECT id FROM incidents)",
  );
  const tied = count("SELECT count(*) AS n FROM log WHERE incident = ?", fresh.id);
  file.close();
  assert.equal(orphans, 0);
  assert.equal(tied, 1, `incident #${fresh.id} is tied to an older incident's lines`);
});

test("every statement of the log, the incidents, the tunes and the traces reads by an index, but the two named here with their reason", () => {
  const dir = join(ROOM_HOME, "operations-plans");
  rmSync(dir, { recursive: true, force: true });
  const store = new OperationsStore(dir, 1000);
  store.record("mail", "mail: delivery to x failed", "mail|x");
  store.record("gc", "gc: deleted 1", null);
  store.lines({ district: "mail", since: "2026-10-01", words: "failed" }, 5);
  store.lines({ since: "2026-10-01" }, 5);
  store.incident(1);
  store.incidents("2026-10-01", 10);
  store.untold("2026-10-16T09:00:00.000Z", 10);
  store.told([1]);
  store.setState(1, "acknowledged", "seen");
  const trace = store.openTrace("hq-1", 1, "The store is locked by a long write.");
  store.addNote(trace.id, "evidence", "the lock lasts five seconds");
  const tune = store.addTune({
    seat: "hq-1",
    path: "room.work.busyTimeoutMs",
    before: "5000",
    after: "8000",
    reason: "locked writes",
    evidence: "five-second locks",
    baseline: "{}",
    trace: trace.id,
    reverts: null,
  });
  store.tune(tune.id);
  store.tunes(10);
  store.standing("2026-10-01");
  store.revertsOf("room.work.busyTimeoutMs", "2026-10-01");
  store.trace(trace.id);
  store.openTraces();
  store.closeIdleTraces(new Date("2026-10-01T00:00:00.000Z"), "left open and untouched");
  store.closeTrace(trace.id, "the timeout was raised");
  store.expire({
    log: new Date("2026-10-01T00:00:00.000Z"),
    most: 5,
    incidents: new Date("2026-10-01T00:00:00.000Z"),
    traces: new Date("2026-10-01T00:00:00.000Z"),
  });
  // newest first to their limit: the log of all districts, and the tunes
  const whole = [
    "SELECT at, district, line FROM log WHERE at >=",
    "SELECT id, at, seat, path, before, after, reason, evidence, baseline, trace, reverts FROM tunes ORDER BY id DESC",
  ];
  const scans = plansOf(store)
    .map(({ sql, plan }) => ({ sql: sql.replace(/\s+/g, " ").trim(), plan }))
    .filter(({ plan }) => /\bSCAN (log|incidents|i|tunes|t|traces|trace_notes)\b(?! USING)/.test(plan))
    .filter(({ sql }) => !whole.some((known) => sql.startsWith(known)));
  assert.deepEqual(scans, []);
  store.close();
});

test("a district whose store cannot open lets go of the vitals it was given", () => {
  const blocker = join(ROOM_HOME, "operations-blocker");
  writeFileSync(blocker, "");
  const vitals = new Vitals();
  const close = vitals.close.bind(vitals);
  let closed = 0;
  vitals.close = () => {
    closed += 1;
    close();
  };
  assert.throws(
    () =>
      new Operations({
        dir: join(blocker, "store"),
        cards: NO_CARDS,
        busyTimeoutMs: 1000,
        policy: () => ({}),
        persist() {},
        operators: () => [],
        mail: async () => {},
        readings: {},
        echo() {},
        vitals,
      }),
    /ENOTDIR/,
  );
  assert.equal(closed, 1);
  close();
});

test("a measure whose low point keeps rising is told once a window; one that rises and falls back is not", () => {
  const MB = 1024 * 1024;
  let minute = 0;
  // the heap climbs and drops back as it is collected: one low point rises with it, the other stays
  const heap = () => (minute % 5 === 0 ? 200 : 260) + 2 * minute;
  const rss = () => (minute % 5 === 0 ? 400 : 550);
  const vitals = new Vitals(
    () => [],
    () => ({ "mail waiting": 3 }),
    () => ({ heapUsed: heap() * MB, rss: rss() * MB }),
  );
  // a store elsewhere in the room was slow before the first minute: the minute tells that too
  const dir = join(ROOM_HOME, "vitals-rising", "knowledge");
  rmSync(dirname(dir), { recursive: true, force: true });
  const elsewhere = new SlowKnowledge(dir, 1000);
  elsewhere.slowCall();
  elsewhere.close();
  const told: string[] = [];
  for (minute = 0; minute < 120; minute += 1) told.push(...vitals.minute().map(({ line }) => `${minute} ${line}`));
  const rising = told.filter((line) => line.includes(" did not come down "));
  assert.deepEqual(rising, [
    "59 room: room heap MB did not come down in the last 60 minutes: its low point rose from 200 to 290",
    "119 room: room heap MB did not come down in the last 60 minutes: its low point rose from 320 to 410",
  ]);
  assert.ok(
    rising.every((line) => incidentOf(line.replace(/^\d+ /, "")) !== null),
    "each is trouble the operator hears of",
  );
  const trend = vitals.reading().trend as {
    name: string;
    now: number;
    change10: number | null;
    change60: number | null;
  }[];
  assert.deepEqual(
    trend.find((one) => one.name === "room heap MB"),
    { name: "room heap MB", now: 498, change10: 20, change60: 120, minutes: 120 },
  );
  assert.deepEqual(trend.find((one) => one.name === "mail waiting")?.change60, 0);
  vitals.close();
});

test("a minute that held the loop says how long its longest garbage collection took, and memory outside the heap is a measure of its own", async () => {
  const MB = 1024 * 1024;
  const vitals = new Vitals(
    () => [],
    () => ({}),
    () => ({ heapUsed: 70 * MB, rss: 800 * MB, external: 610 * MB, arrayBuffers: 600 * MB }),
    () => 286,
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  for (const until = Date.now() + 400; Date.now() < until;);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const [{ line }] = vitals.minute();
  vitals.close();
  assert.match(
    line,
    /^room: the event loop was slow, held up to \d+ ms in the last minute; its longest garbage collection took 286 ms$/,
  );
  assert.notEqual(incidentOf(line), null);
  const reading = vitals.reading() as { externalMb: number; buffersMb: number; trend: { name: string; now: number }[] };
  assert.equal(reading.externalMb, 610);
  assert.equal(reading.buffersMb, 600);
  assert.ok(reading.trend.some((one) => one.name === "room external MB" && one.now === 610));
});

/** How a statement made slow takes its time: by the clock itself, unless a test steps a clock of its own. */
let holdFor = (ms: number) => {
  for (const until = performance.now() + ms; performance.now() < until;);
};

/** Runs on a store's own connection one statement that holds it `ms`. */
function holdStatement(db: DatabaseSync, row: (sql: string, ms: number) => unknown, ms: number): void {
  db.function("hold", (wait) => (holdFor(Number(wait)), 0));
  row("SELECT hold(?) AS c", ms);
}

/** A project's knowledge store with one statement that holds it `ms`, a few hundred unless asked. */
class SlowKnowledge extends KnowledgeStore {
  slowCall(ms = 300): void {
    holdStatement(this.db, (sql, wait) => this.row(sql, wait), ms);
  }
}

/** A timeline store with one statement made slow on purpose. */
class SlowTimeline extends TimelineStore {
  slowCall(ms = 300): void {
    holdStatement(this.db, (sql, wait) => this.row(sql, wait), ms);
  }
}

test("a slow statement is told once, whether its file is held by one handle or two, and whether its handle closes before the minute or opens again after", () => {
  const dir = join(ROOM_HOME, "vitals-slow", "knowledge");
  rmSync(dirname(dir), { recursive: true, force: true });
  const vitals = new Vitals();
  const slow = () =>
    vitals
      .minute()
      .map(({ line }) => line)
      .filter((line) => line.startsWith("sqlite: the knowledge store was slow"));
  vitals.minute();
  let knowledge = new SlowKnowledge(dir, 1000);
  const other = new KnowledgeStore(dir, 1000);
  knowledge.slowCall();
  assert.deepEqual(
    [slow(), slow(), slow()].map((lines) => lines.length),
    [1, 0, 0],
    "another handle on the same file does not make it new again each minute",
  );
  knowledge.close();
  knowledge = new SlowKnowledge(dir, 1000);
  assert.deepEqual(slow(), [], "a handle opened again brings back nothing told");
  knowledge.slowCall();
  knowledge.slowCall();
  knowledge.close();
  const closed = slow();
  assert.equal(closed.length, 1, "slow calls of a handle closed within the minute are told");
  assert.match(closed[0], /was slow 2 times in the last minute/);
  assert.deepEqual(slow(), []);
  other.close();
  vitals.close();
});

test("a large write-ahead log is told once while it stays large, again after it came down, and each file keeps one series of its own", () => {
  const MB = 1024 * 1024;
  const store = (name: string, file: string, walMb: number, fileMb: number): StoreStat => ({
    name,
    file,
    calls: 0,
    slow: 0,
    slowestMs: 0,
    slowest: "",
    walBytes: walMb * MB,
    fileBytes: fileMb * MB,
  });
  let wal = 80;
  // two projects' knowledge stores share a name; the first file is held by a second handle too
  const stats = () => [
    store("the knowledge store", "/a/knowledge.db", wal, 10),
    store("the knowledge store", "/a/knowledge.db", wal, 10),
    store("the knowledge store", "/b/knowledge.db", 0, 500),
  ];
  const vitals = new Vitals(stats);
  const told: number[] = [];
  for (const [minute, size] of [80, 90, 85, 1, 70].entries()) {
    wal = size;
    const large = vitals.minute().find(({ line }) => /write-ahead log of \d+ MB/.test(line));
    if (large) told.push(minute);
    assert.ok(!large || incidentOf(large.line) !== null, "trouble its operator hears of");
  }
  assert.deepEqual(told, [0, 4]);
  const trend = vitals.reading().trend as { name: string; minutes: number }[];
  const files = trend.filter((one) => / file MB$/.test(one.name));
  assert.equal(files.length, 2, "one series a file");
  assert.ok(
    files.every((one) => one.minutes === 5),
    "a sample a minute",
  );
  vitals.close();
});

test("an event loop held under the host's load, and a statement slow but quicker than the room's own bound, wait for the digest and wake no one; a loop stalled to severeHeldMs wakes its operator though the slow loop's incident was acknowledged, and so does a statement as slow as the room's own bound", async () => {
  const { heldMs, severeHeldMs, ownHeldMs } = settings.vitals;
  const dir = join(ROOM_HOME, "vitals-wakes", "knowledge");
  rmSync(dirname(dir), { recursive: true, force: true });
  // one clock, stepped by what a statement or the loop holds; the vitals' timer runs when the test says
  let stepped = 0;
  const realHold = holdFor;
  holdFor = (ms) => void (stepped += ms);
  mock.method(performance, "now", () => stepped);
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const vitals = new Vitals(
      () => [],
      undefined,
      undefined,
      () => 0,
    );
    /** The vitals' timer runs `ms` late once: the event loop was held that long since its last run. */
    const held = (ms: number) => {
      stepped += ms + 100;
      mock.timers.tick(100);
    };
    vitals.minute();
    const { ops, mailed, at } = operationsAt("operations-wakes", {
      start: "2026-10-15T00:00:00.000Z",
      policy: {},
      deps: { vitals },
    });
    const incidents = () => mailed.filter((one) => one.subject.startsWith("INCIDENT: ")).map((one) => one.body);
    held(severeHeldMs - 1);
    const elsewhere = new SlowTimeline(join(ROOM_HOME, "vitals-wakes-elsewhere", "timeline"), 1000);
    elsewhere.slowCall(ownHeldMs - 1);
    elsewhere.close();
    held(0);
    await ops.tick();
    assert.deepEqual(incidents(), [], "a held loop or a statement under the room's own bound woke the operator");
    const listed = (ops.act("hq-1", { do: "incidents" }) as { incidents: string[] }).incidents;
    const slowLoop = listed.find((line) => /\[room\] room: the event loop was slow, held up to \d+ ms/.test(line));
    assert.ok(slowLoop && heldMs <= severeHeldMs - 1, listed.join(" | "));
    ops.act("hq-1", { do: "ack", id: Number(/^#(\d+)/.exec(slowLoop)![1]), note: "Known: the host is loaded." });

    at("2026-10-15T00:20:00.000Z");
    held(severeHeldMs);
    await ops.tick();
    assert.equal(incidents().length, 1, "the stalled loop woke no operator");
    assert.match(incidents()[0], new RegExp(`\\[room\\] room: the event loop stalled, held up to ${severeHeldMs} ms`));
    assert.doesNotMatch(incidents()[0], /was slow|timeline store/);

    at("2026-10-15T00:40:00.000Z");
    const knowledge = new SlowKnowledge(dir, 1000);
    knowledge.slowCall(ownHeldMs);
    knowledge.close();
    await ops.tick();
    assert.equal(incidents().length, 2, "a statement as slow as the room's own bound woke no operator");
    assert.match(
      incidents()[1],
      new RegExp(`sqlite: the knowledge store was slow 1 times in the last minute, its slowest ${ownHeldMs} ms`),
    );

    at("2026-10-16T00:00:00.000Z");
    await ops.tick();
    const digest = mailed.find((one) => one.subject === "DIGEST: the room in the last day");
    assert.match(digest?.body ?? "", /\[room\] room: the event loop was slow/, "the digest keeps the reading");
    assert.match(
      digest?.body ?? "",
      /\[sqlite\] sqlite: the timeline store was slow/,
      "the digest keeps the statement",
    );
    ops.close();
  } finally {
    mock.timers.reset();
    mock.restoreAll();
    holdFor = realHold;
  }
});

test("the event loop's hold is read on the monotonic clock: a wall clock that steps is no hold, a gap of suspendMs with the process near idle is a host that slept, and a shorter gap, or one with the process busy, is a stall", () => {
  const { suspendMs, ownHeldMs } = settings.vitals;
  let now = 0;
  let cpuUs = 0;
  mock.method(performance, "now", () => now);
  mock.method(process, "cpuUsage", (since?: NodeJS.CpuUsage) => ({
    user: cpuUs - (since?.user ?? 0),
    system: 0 - (since?.system ?? 0),
  }));
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-10-15T00:00:00.000Z") });
  try {
    const vitals = new Vitals(
      () => [],
      undefined,
      undefined,
      () => 0,
    );
    /** The vitals' timer runs `ms` late once, the process having spent `cpuMs` of CPU since its last run. */
    const late = (ms: number, cpuMs = 0) => {
      now += ms + 100;
      cpuUs += cpuMs * 1000;
      mock.timers.tick(100);
    };
    const loop = () =>
      vitals
        .minute()
        .filter(({ line }) => line.startsWith("room: the event loop"))
        .map(({ line, wakes }) => [line.replace(/;.*/, ""), wakes]);
    for (const step of [suspendMs - 1, 3_600_000]) {
      mock.timers.setTime(Date.now() + step);
      late(0);
      assert.deepEqual(loop(), [], `a wall clock ${step} ms on read as a hold`);
    }
    late(suspendMs, ownHeldMs - 1);
    assert.deepEqual(loop(), [], "a host that slept read as a hold");
    late(suspendMs - 1);
    assert.deepEqual(loop(), [
      [`room: the event loop stalled, held up to ${suspendMs - 1} ms in the last minute`, true],
    ]);
    late(31_563);
    assert.deepEqual(loop(), [["room: the event loop stalled, held up to 31563 ms in the last minute", true]]);
    late(suspendMs, ownHeldMs);
    assert.deepEqual(loop(), [[`room: the event loop stalled, held up to ${suspendMs} ms in the last minute`, true]]);
    late(suspendMs, ownHeldMs - 1);
    assert.deepEqual(loop(), [], "the CPU a host that slept spent was read since before its gap");
    vitals.close();
  } finally {
    mock.timers.reset();
    mock.restoreAll();
  }
});

test("a run of the room's own work past ownHeldMs is said, but one of suspendMs with the process near idle, through which the host slept", () => {
  const { suspendMs, ownHeldMs } = settings.vitals;
  let now = 0;
  let cpuUs = 0;
  mock.method(performance, "now", () => now);
  mock.method(process, "cpuUsage", (since?: NodeJS.CpuUsage) => ({
    user: cpuUs - (since?.user ?? 0),
    system: 0 - (since?.system ?? 0),
  }));
  try {
    for (const [ms, cpuMs, lines] of [
      [ownHeldMs - 1, 0, 0],
      [ownHeldMs, 0, 1],
      [suspendMs - 1, 0, 1],
      [suspendMs, ownHeldMs - 1, 0],
      [suspendMs, ownHeldMs, 1],
    ]) {
      const said: string[] = [];
      const answer = timed(
        "mail",
        "a pass",
        (line) => said.push(line),
        () => {
          now += ms;
          cpuUs += cpuMs * 1000;
          return "done";
        },
      );
      assert.equal(answer, "done");
      assert.equal(said.length, lines, `a run of ${ms} ms on ${cpuMs} ms of CPU: ${said.join() || "nothing said"}`);
    }
  } finally {
    mock.restoreAll();
  }
});

test("a low point that keeps rising opens its incident for the readings and wakes no one, nor sends a digest by itself; a store as slow as the room's own bound still wakes, and the digest it opens lists the rise", async () => {
  const MB = 1024 * 1024;
  const WINDOW = settings.vitals.trend.windowMinutes;
  let minute = 0;
  const vitals = new Vitals(
    () => [],
    () => ({}),
    () => ({ heapUsed: (200 + 2 * minute) * MB, rss: 400 * MB }),
  );
  for (; minute < WINDOW - 1; minute += 1) vitals.minute();
  const { ops, mailed, at } = operationsAt("operations-rising-wakes", {
    start: "2026-10-15T00:00:00.000Z",
    policy: {},
    deps: { vitals },
  });
  // the window's last minute: the low point stands above the one at its start
  await ops.tick();
  const listed = (ops.act("hq-1", { do: "incidents" }) as { incidents: string[] }).incidents;
  assert.ok(
    listed.some((line) => /room heap MB did not come down/.test(line)),
    `the rise is not in the incidents: ${listed.join(" | ")}`,
  );
  assert.deepEqual(
    mailed.map((one) => one.subject),
    [],
    "the rise woke the operator",
  );
  at("2026-10-16T00:00:00.000Z");
  await ops.tick();
  assert.deepEqual(
    mailed.map((one) => one.subject),
    [],
    "the rise alone sent a digest",
  );

  // a window later the low point has risen again, and a store was slow beside it
  for (let more = 0; more < WINDOW; more += 1) {
    minute += 1;
    await ops.tick();
  }
  const dir = join(ROOM_HOME, "vitals-rising-slow", "knowledge");
  rmSync(dirname(dir), { recursive: true, force: true });
  const knowledge = new SlowKnowledge(dir, 1000);
  knowledge.slowCall(settings.vitals.ownHeldMs + 50);
  knowledge.close();
  at("2026-10-16T00:20:00.000Z");
  await ops.tick();
  const incidents = mailed.filter((one) => one.subject.startsWith("INCIDENT: "));
  assert.ok(
    incidents.some((one) => /sqlite: the knowledge store was slow/.test(one.body)),
    `the slow store woke no operator: ${mailed.map((one) => one.subject).join(" | ")}`,
  );
  assert.ok(
    incidents.every((one) => !/did not come down/.test(one.body)),
    "the rise is in an incident mail",
  );
  at("2026-10-17T00:00:00.000Z");
  await ops.tick();
  const digest = mailed.find((one) => one.subject === "DIGEST: the room in the last day");
  assert.match(digest?.body ?? "", /room heap MB did not come down/, "the digest leaves the rise out");
  ops.close();
});

/** A card of `lead` opened in `store` at the store's clock. */
const cardOf = (store: OperationsStore, lead: string) =>
  store.openCard({
    lead,
    first: lead,
    seq: 1,
    openedBy: "create",
    owner: "seat",
    project: "/work/app",
    plugin: "0.0.0",
    seams: "[]",
    timeline: "off",
  });

test("the cards of a run's Leads are read by their Lead's index: how many are open, and the one closed last, by its close and then its id; the floor of what is news is read by the index of closes", () => {
  const dir = join(ROOM_HOME, "operations-done");
  rmSync(dir, { recursive: true, force: true });
  let now = new Date("2026-10-01T00:00:00.000Z");
  const store = new OperationsStore(dir, 1000, () => now);
  for (let n = 0; n < 50; n += 1) store.closeCard(cardOf(store, `other-${n}`), "done");
  const first = cardOf(store, "lead-a");
  const second = cardOf(store, "lead-b");
  const third = cardOf(store, "lead-b");
  assert.deepEqual(store.leadCardsSummary(["lead-a", "lead-b"]), { openCount: 3, latestClosed: null });
  now = new Date("2026-10-02T00:00:00.000Z");
  store.closeCard(second, "done");
  store.closeCard(first, "archived");
  now = new Date("2026-10-01T12:00:00.000Z");
  store.closeCard(third, "done");
  const latest = (leads: string[]) => {
    const { openCount, latestClosed } = store.leadCardsSummary(leads);
    return { openCount, latestClosed: latestClosed && { ...latestClosed } };
  };
  // closed at the same time, the one opened later stands for both; one opened later still, but closed before, does not
  assert.deepEqual(latest(["lead-a", "lead-b"]), {
    openCount: 0,
    latestClosed: { id: second, closedAt: "2026-10-02T00:00:00.000Z", closedBy: "done" },
  });
  assert.deepEqual(latest(["lead-a"]).latestClosed, {
    id: first,
    closedAt: "2026-10-02T00:00:00.000Z",
    closedBy: "archived",
  });
  assert.deepEqual(store.leadCardsSummary([]), { openCount: 0, latestClosed: null });
  store.keepDoneFloor();
  const plans = plansOf(store)
    .map(({ sql, plan }) => ({ sql: sql.replace(/\s+/g, " ").trim(), plan }))
    .filter(({ sql }) => /FROM run_cards WHERE (lead IN|closed_at IS NOT NULL)/.test(sql));
  assert.equal(plans.length, 3, JSON.stringify(plans));
  for (const { sql, plan } of plans) {
    assert.doesNotMatch(plan, /\bSCAN run_cards\b/, sql);
    assert.match(plan, sql.includes("lead IN") ? /INDEX run_cards_by_lead\b/ : /INDEX run_cards_by_closed\b/, sql);
  }
  store.close();
});

test("the floor of what is news is kept once, at the close of the card closed last; a seat's mark stands above it, and goes with the cards closed before the cards' keep, the floor and later marks staying", () => {
  const dir = join(ROOM_HOME, "operations-floor");
  rmSync(dir, { recursive: true, force: true });
  let now = new Date("2026-10-01T00:00:00.000Z");
  const store = new OperationsStore(dir, 1000, () => now);
  store.keepDoneFloor();
  assert.equal(store.doneWatermark("sup-1"), "", "a room with no card closed: every close is news");
  store.close();

  const upgraded = join(ROOM_HOME, "operations-floor-upgraded");
  rmSync(upgraded, { recursive: true, force: true });
  const old = new OperationsStore(upgraded, 1000, () => now);
  old.closeCard(cardOf(old, "lead-a"), "done");
  cardOf(old, "lead-b");
  now = new Date("2026-10-03T00:00:00.000Z");
  old.keepDoneFloor();
  assert.equal(old.doneWatermark("sup-1"), "2026-10-01T00:00:00.000Z");
  old.closeCard(old.openCardOf("lead-b")!, "done");
  old.keepDoneFloor();
  assert.equal(old.doneWatermark("sup-1"), "2026-10-01T00:00:00.000Z", "the floor moved");
  old.markDoneNotified("sup-1", "2026-10-03T00:00:00.000Z");
  old.markDoneNotified("sup-2", "2026-10-01T00:00:00.000Z");
  assert.deepEqual(
    ["sup-1", "sup-2", "sup-3"].map((seat) => old.doneWatermark(seat)),
    ["2026-10-03T00:00:00.000Z", "2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z"],
  );
  old.expireCards("2026-10-02T00:00:00.000Z", 100);
  assert.deepEqual(
    [old.markOf("notify:seat:sup-1"), old.markOf("notify:seat:sup-2"), old.markOf("notify:floor")],
    ["2026-10-03T00:00:00.000Z", null, "2026-10-01T00:00:00.000Z"],
  );
  assert.equal(old.leadCardsSummary(["lead-a"]).latestClosed, null, "the card went, and its mark stayed");
  old.close();
});

const KEPT_DAYS = "knowledge.keepDays";

/** An operations district that keeps its changes in a policy file of its own, which starts as the policy it holds. */
function operationsOnFile() {
  const name = `operations-file-${(homes += 1)}`;
  const file = join(ROOM_HOME, `${name}.json`);
  const policy = { knowledge: { keepDays: 60 } };
  writeFileSync(file, JSON.stringify({ ...policy, mail: { port: 7 } }));
  const rig = operationsAt(name, {
    start: "2026-10-15T00:00:00.000Z",
    policy,
    deps: {
      readings: { knowledge: () => ({ entries: 2 }) },
      persist: (path, value) => writePolicyKey(file, path, value),
    },
  });
  readKnowledge(rig.ops);
  const tune = (value: number) => rig.ops.act("hq-1", { do: "tune", path: KEPT_DAYS, value, ...GROUNDS });
  return { ...rig, policy, file, tune };
}

const UNREADABLE: [string, string | null][] = [
  ["a trailing comma", '{ "knowledge": { "keepDays": 60 }, }'],
  ["null", "null"],
  ["a list", "[]"],
  ["a number", "7"],
  ["no file", null],
];

for (const [what, text] of UNREADABLE)
  test(`a policy file that holds no policy (${what}) refuses a change and an undoing, and stays as it is, as does the policy in force`, () => {
    const { ops, policy, file, tune } = operationsOnFile();
    const made = tune(30) as { id: number };
    if (text === null) rmSync(file);
    else writeFileSync(file, text);
    assert.throws(() => writePolicyKey(file, KEPT_DAYS, 20), OperationsRefused);
    assert.throws(() => tune(20), OperationsRefused);
    assert.throws(() => ops.act("hq-1", { do: "revert", id: made.id, ...GROUNDS }), OperationsRefused);
    assert.equal(readOr(file), text, "the file was written over");
    assert.equal(policy.knowledge.keepDays, 30, "the policy in force changed");
    assert.equal((ops.act("hq-1", { do: "policy" }) as { changes: string[] }).changes.length, 1);
    ops.close();
  });

/** A file's text, null where there is none. */
function readOr(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

test("a policy file that cannot be written refuses the change and leaves the policy in force", () => {
  const { ops, policy, file, tune } = operationsOnFile();
  const before = readFileSync(file, "utf8");
  mkdirSync(`${file}.tmp`);
  assert.throws(() => tune(30), OperationsRefused);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(policy.knowledge.keepDays, 60);
  ops.close();
});

test("a change made to a policy file an editor saved with a byte order mark keeps its other keys", () => {
  const { ops, policy, file, tune } = operationsOnFile();
  writeFileSync(file, `\uFEFF${readFileSync(file, "utf8")}`);
  tune(30);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { knowledge: { keepDays: 30 }, mail: { port: 7 } });
  assert.equal(policy.knowledge.keepDays, 30);
  ops.close();
});

test("a change or an undoing the record cannot keep is taken back, on disk and in force", () => {
  const { ops, dir, policy, file, tune } = operationsOnFile();
  const made = tune(30) as { id: number };
  const blocker = new DatabaseSync(join(dir, "operations.db"));
  blocker.exec("BEGIN IMMEDIATE");
  const days = () => [JSON.parse(readFileSync(file, "utf8")).knowledge.keepDays, policy.knowledge.keepDays];
  try {
    assert.throws(() => tune(20));
    assert.deepEqual(days(), [30, 30]);
    assert.throws(() => ops.act("hq-1", { do: "revert", id: made.id, ...GROUNDS }));
    assert.deepEqual(days(), [30, 30]);
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
  }
  tune(20);
  assert.deepEqual(days(), [20, 20]);
  ops.close();
});
