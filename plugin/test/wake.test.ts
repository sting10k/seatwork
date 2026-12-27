import signals from "../shared/signals.json";
import { hostOf, installRoom, MAIL_CHARS, MAIL_POLICY, PROJECT, shipSql } from "./support/room";
import { withPlugin } from "./support/plugin";
import { roomSeats } from "./support/seats";
import { fastestInTurns } from "./support/timing";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { MailError } from "../server/coordination/address";
import { MailEngine, type NewMail } from "../server/coordination/engine";
import { inbox } from "../server/coordination/reader";
import { MailStore } from "../server/coordination/store";
import type { RoomContext } from "../server/room/context";
import { refused, sendMail } from "../server/room/mail-tools";
import { storeStats } from "../server/sqlite";
import config from "../shared/mail.json";
import { delivered, mailRoom, namesOf, openList, seatRecord } from "./support/mail";

const WORDS = new Set([...signals.signals, ...signals.room, ...signals.notices].map((row) => row.name));
import { plansOf } from "./support/plans";

shipSql();

const MINUTE = 60_000;
const START = Date.parse("2026-10-15T08:00:00Z");
const ROOM = { agentId: "room", role: "system" };

/** A room of stand-in seats: `state` sets a seat's status (null: the daemon no longer has it, "lost": it cannot be read), `reads` counts the app's reads of a seat, `logs` the room's log lines, `look` runs the room's look for due wake-ups and its minute's sweep, `pass` moves the clock and looks, `call` is a tool call answered as JSON or as the refusal. */
interface Rig {
  engine: MailEngine;
  room: RoomContext;
  sent: Map<string, string[]>;
  state: Map<string, string | null>;
  reads: { n: number };
  logs: string[];
  clock: { ms: number; step?: number };
  dir: string;
  at(minutes: number): string;
  look(): Promise<void>;
  pass(minutes: number): Promise<void>;
  call(seat: string, args: Record<string, unknown>): Promise<any>;
}

const names = <T extends string>(...roles: T[]) => namesOf("wake", ...roles);

/** A project of its own with a mail store of its own, a clock the test moves, and seats that keep what they are sent: one `running` is in a turn, a null one gone, a `lost` one the app does not answer for. */
function rig(
  seats: [string, string, string | null][],
  shared?: { dir: string; clock: { ms: number; step?: number } },
): Rig {
  const dir = shared?.dir ?? mkdtempSync(join(PROJECT, "wake-"));
  const clock = shared?.clock ?? { ms: START };
  const sent = new Map<string, string[]>();
  const state = new Map<string, string | null>();
  const reads = { n: 0 };
  const logs: string[] = [];
  const handle = (id: string) => ({
    refresh: async () => {
      reads.n += 1;
      if (state.get(id) === "lost") throw new Error("timeout");
    },
    current: () =>
      state.get(id) === null ? null : { status: state.get(id) === "lost" ? "idle" : (state.get(id) ?? "idle") },
    deliver: async (text: string, options: { messageId: string }) => {
      if (state.get(id) === null) throw Object.assign(new Error(`refused: ${id}`), { code: "agent_not_found" });
      if (state.get(id) === "lost") throw new Error("timeout");
      sent.set(id, [...(sent.get(id) ?? []), text]);
      return { messageId: options.messageId, status: "dispatched" };
    },
  });
  const paseo = { agents: { ref: (id: string) => handle(id) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, (line) => logs.push(line), {
    mailChars: MAIL_CHARS,
    homeOf: (root: string) => root,
    rootOf: () => dir,
    // a clock with a step moves at each read, as real time passes between two reads of one pass
    now: () => new Date((clock.ms += clock.step ?? 0)),
  });
  for (const [id, role, parent] of seats) engine.rememberSeat(seatRecord(id, role, parent, { cwd: dir, project: dir }));
  engine.runs = (id) => state.get(id) === "running";
  const room = mailRoom(engine, { host: { live: openList(seats.map(([id]) => id)) } });
  return {
    engine,
    room,
    sent,
    state,
    reads,
    logs,
    clock,
    dir,
    at: (minutes) => new Date(clock.ms + minutes * MINUTE).toISOString(),
    async look() {
      await engine.wakeDue();
      await engine.sweep();
    },
    async pass(minutes) {
      clock.ms += minutes * MINUTE;
      await this.look();
    },
    async call(seat, args) {
      try {
        return JSON.parse(await sendMail(room, seat, args));
      } catch (error) {
        return (JSON.parse(refused(room, seat, error).message) as { error: MailError }).error;
      }
    },
  };
}

const got = (r: Rig, seat: string) => r.sent.get(seat) ?? [];

const mail = (to: string, subject: string, more: Partial<NewMail> = {}): NewMail => ({
  from: ROOM,
  to,
  priority: "action",
  signal: WORDS.has(subject.split(":")[0]) ? subject.split(":")[0] : "",
  subject,
  body: `body of ${subject}`,
  needs: "nothing",
  ...more,
});

/** The mail store of a rig's project goes the way a lost disk takes it: its file and its logs. */
function loseDatabase(r: Rig): void {
  r.engine.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(r.dir, "mail", `mail.db${suffix}`), { force: true });
}

test("a wake-up fires on the first pass after its time, as one WAKE mail that starts a turn though nothing else arrives", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  const set = await r.call(id.lead, { action: "wake", in_minutes: 20, note: "look at the CI run again" });
  assert.equal(typeof set.wake, "number");
  assert.equal(set.at, "2026-10-15T08:20:00.000Z");
  await r.pass(19);
  assert.deepEqual(got(r, id.lead), [], "not yet");
  await r.pass(1);
  assert.equal(got(r, id.lead).length, 1);
  assert.match(
    got(r, id.lead)[0],
    /^<mail id="\d+" at="[^"]+" from="room" subject="WAKE: look at the CI run again" needs="nothing" thread="m\d+">\nlook at the CI run again\n<\/mail>$/,
  );
  await r.pass(5);
  assert.equal(got(r, id.lead).length, 1, "fired once");
  assert.equal((await r.call(id.lead, { action: "wakes" })).wakes.length, 0);
});

test("a pending wake-up is not read with other mail, not taken by the inbox, and not counted as held mail", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  await r.call(id.lead, { action: "wake", in_minutes: 60, note: "read the trace" });
  assert.equal(r.engine.holding(id.lead), undefined);
  assert.equal(inbox(r.engine, id.lead, {}, r.clock.ms), "inbox empty");
  await r.engine.post({
    from: { agentId: "room", role: "system" },
    to: id.lead,
    priority: "action",
    signal: "",
    subject: "rebase now",
    body: "Rebase.",
    needs: "nothing",
  });
  assert.equal(got(r, id.lead).length, 1);
  assert.doesNotMatch(got(r, id.lead)[0], /WAKE/);
  assert.equal((await r.call(id.lead, { action: "wakes" })).wakes.length, 1);
});

test("a pass with no wake-up due reads no seat from the app", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  for (const seat of [id.lead, id.peer]) await r.call(seat, { action: "wake", in_minutes: 30, note: "later" });
  const before = r.reads.n;
  await r.pass(10);
  assert.equal(r.reads.n, before);
});

test("a wake-up set before a restart fires at the first pass after the room starts again, however long it was down", async () => {
  const id = names("lead");
  const first = rig([[id.lead, "lead", null]]);
  await first.call(id.lead, { action: "wake", at: "2026-10-15T09:00:00Z", note: "check the deploy" });
  first.engine.close();
  first.clock.ms += 3 * 24 * 60 * MINUTE;
  const next = rig([[id.lead, "lead", null]], first);
  assert.equal((await next.call(id.lead, { action: "wakes" })).wakes.length, 1, "kept in the store");
  await next.look();
  assert.equal(got(next, id.lead).length, 1);
  assert.match(got(next, id.lead)[0], /subject="WAKE: check the deploy"/);
  next.engine.close();
});

test("a wake-up of a seat that is archived is dropped and delivered to nobody; one whose seat cannot be read waits, looked at again a minute later", async () => {
  const id = names("lead", "gone", "lost");
  const r = rig([
    [id.lead, "lead", null],
    [id.gone, "peer", id.lead],
    [id.lost, "peer", id.lead],
  ]);
  await r.call(id.gone, { action: "wake", in_minutes: 5, note: "nobody reads this" });
  await r.call(id.lost, { action: "wake", in_minutes: 5, note: "read me when the app answers" });
  r.state.set(id.gone, null);
  r.state.set(id.lost, "lost");
  await r.pass(6);
  assert.deepEqual(got(r, id.gone), []);
  assert.deepEqual(got(r, id.lost), []);
  assert.equal(r.engine.storeOf(id.gone)!.count(), 0, "no mail was made for the seat that is gone");
  assert.equal((await r.call(id.lost, { action: "wakes" })).wakes.length, 1, "kept for a later look");
  r.state.delete(id.lost);
  await r.pass(1);
  assert.equal(got(r, id.lost).length, 1);
  const store = r.engine.storeOf(id.lost)!;
  assert.equal(
    store.wakeUpsOf(id.gone, 10).length + store.wakeUpsOf(id.lost, 10).length,
    0,
    "none is left in the store",
  );
});

test("a wake-up follows a seat to the seat that replaces it, whether the old seat was woken by it or set it", async () => {
  const id = names("lead", "old", "next");
  const r = rig([
    [id.lead, "lead", null],
    [id.old, "peer", id.lead],
    [id.next, "peer", id.lead],
  ]);
  await r.call(id.old, { action: "wake", in_minutes: 10, note: "own check" });
  await r.call(id.lead, { action: "wake", to: id.old, in_minutes: 10, note: "from the lead" });
  await r.call(id.old, { action: "wake", to: "owner", in_minutes: 10, note: "set by the old seat" });
  await r.engine.move(id.old, id.next);
  r.state.set(id.old, null);
  await r.pass(11);
  assert.deepEqual(got(r, id.old), []);
  assert.equal(got(r, id.next).length, 2);
  assert.match(got(r, id.next).join("\n"), /own check[\s\S]*from the lead|from the lead[\s\S]*own check/);
  assert.equal(got(r, id.lead).length, 1);
  assert.match(got(r, id.lead)[0], new RegExp(`Set by peer ${id.next.slice(0, 8)}`));
});

test("a wake-up for another seat goes only where the workflow's routes let the caller mail, and says who set it", async () => {
  const id = names("sup", "lead", "other");
  const r = rig([
    [id.sup, "supervisor", null],
    [id.lead, "lead", id.sup],
    [id.other, "lead", id.sup],
  ]);
  const down = await r.call(id.sup, { action: "wake", to: id.lead, in_minutes: 5, note: "report your progress" });
  assert.equal(typeof down.wake, "number");
  const sideways = await r.call(id.lead, { action: "wake", to: id.other, in_minutes: 5, note: "no" });
  assert.equal(sideways.code, "ROUTE_REFUSED");
  const up = await r.call(id.lead, { action: "wake", to: "owner", in_minutes: 5, note: "ask me about the build" });
  assert.equal(typeof up.wake, "number");
  const stranger = await r.call(id.other, { action: "wake", to: id.lead, in_minutes: 5, note: "no" });
  assert.equal(stranger.code, "ROUTE_REFUSED");
  await r.pass(6);
  assert.match(got(r, id.lead)[0], /report your progress/);
  assert.match(got(r, id.lead)[0], /\n\nSet by owner\.\n/);
  assert.match(got(r, id.sup)[0], new RegExp(`Set by lead ${id.lead.slice(0, 8)}`));
});

test("a wake-up a Lead sets for its Peer reaches the Peer as the Lead's own note", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 5, note: "report your progress" });
  await r.pass(6);
  assert.deepEqual(got(r, id.peer), ["report your progress"]);
  assert.deepEqual(got(r, id.lead), []);
});

test("wakes lists what is pending for the caller and what it set for others; unwake cancels one for the seat it wakes or the seat that set it, no one else", async () => {
  const id = names("lead", "peer", "other");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
    [id.other, "peer", id.lead],
  ]);
  const own = await r.call(id.peer, { action: "wake", in_minutes: 30, note: "mine" });
  const set = await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 20, note: "from lead" });
  const elsewhere = await r.call(id.other, { action: "wake", in_minutes: 40, note: "not yours" });
  const seen = await r.call(id.peer, { action: "wakes" });
  assert.deepEqual(
    seen.wakes.map((w: { id: number }) => w.id),
    [set.wake, own.wake],
    "soonest first, and none of another seat's",
  );
  assert.equal(seen.wakes[0].by, "owner");
  assert.equal(seen.wakes[1].by, "you");
  assert.equal((await r.call(id.lead, { action: "wakes" })).wakes[0].seat, `peer ${id.peer}`);
  // a seat that neither set nor holds it is told no such wake-up, as for an id that never was
  assert.equal((await r.call(id.peer, { action: "unwake", id: elsewhere.wake })).code, "UNKNOWN_WAKE");
  assert.equal((await r.call(id.lead, { action: "unwake", id: elsewhere.wake })).code, "UNKNOWN_WAKE");
  assert.deepEqual(await r.call(id.peer, { action: "unwake", id: 99_999 }).then(({ code, next }) => ({ code, next })), {
    code: "UNKNOWN_WAKE",
    next: { tool: "seatwork_mail", args: { action: "wakes" } },
  });
  assert.equal((await r.call(id.peer, { action: "unwake", id: set.wake })).canceled, set.wake, "the seat it wakes");
  assert.equal((await r.call(id.lead, { action: "unwake", id: `#${set.wake}` })).code, "UNKNOWN_WAKE", "once");
  const second = await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 20, note: "again" });
  assert.equal((await r.call(id.lead, { action: "unwake", id: second.wake })).canceled, second.wake, "the setter");
  const third = await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 20, note: "once more" });
  assert.ok(third.wake > second.wake, "an id of a canceled wake-up is not given to the next");
  await r.call(id.lead, { action: "unwake", id: third.wake });
  await r.pass(50);
  assert.equal(got(r, id.peer).length, 1, "only the one that stayed");
  assert.match(got(r, id.peer)[0], /mine/);
});

test("a wake-up is refused unless its time is an ISO time with a zone or minutes, between a minute and the horizon, with a note within its cap", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  const code = async (args: Record<string, unknown>) =>
    (await r.call(id.lead, { action: "wake", note: "n", ...args })).code;
  assert.equal(await code({}), "INVALID_ARGUMENT", "neither");
  assert.equal(await code({ in_minutes: 5, at: "2026-10-15T09:00:00Z" }), "INVALID_ARGUMENT", "both");
  assert.equal(await code({ at: "2026-10-16T09:00:00" }), "INVALID_ARGUMENT", "no zone");
  assert.equal(await code({ at: "tomorrow morning" }), "INVALID_ARGUMENT");
  assert.equal(await code({ at: "2026-13-45T09:00:00Z" }), "INVALID_ARGUMENT");
  assert.equal(await code({ in_minutes: "soon" }), "INVALID_ARGUMENT");
  assert.equal(await code({ in_minutes: 0.5 }), "INVALID_ARGUMENT", "under a minute");
  assert.equal(await code({ at: "2026-10-15T08:00:30Z" }), "INVALID_ARGUMENT", "under a minute");
  assert.equal(await code({ in_minutes: config.wake.maxDays * 1440 + 1 }), "INVALID_ARGUMENT", "past the horizon");
  assert.equal(await code({ note: "", in_minutes: 5 }), "INVALID_ARGUMENT", "no note");
  const tooSoon = await r.call(id.lead, { action: "wake", in_minutes: 0, note: "n" });
  assert.deepEqual(Object.keys(tooSoon.fix).sort(), ["earliest", "latest", "now"], "the window is said");
  // the shortest and the farthest time are accepted
  assert.equal((await r.call(id.lead, { action: "wake", in_minutes: 1, note: "n" })).at, "2026-10-15T08:01:00.000Z");
  const zoned = await r.call(id.lead, { action: "wake", at: "2026-10-15T16:00:00+07:00", note: "n" });
  assert.equal(zoned.at, "2026-10-15T09:00:00.000Z", "the answer is in UTC");
  assert.equal(
    (
      await r.call(id.lead, {
        action: "wake",
        in_minutes: config.wake.maxDays * 1440,
        note: "n",
      })
    ).wake > 0,
    true,
  );
  assert.equal(await r.call(id.lead, { action: "bogus" }).then((e) => e.code), "INVALID_ARGUMENT");
});

test("wakes lists a bounded number of wake-ups, soonest first, and says when more wait", async () => {
  const id = names("lead");
  const peers = Array.from({ length: 16 }, (_, i) => `${id.lead}-p${i}`);
  const r = rig([
    [id.lead, "lead", null],
    ...peers.map((peer): [string, string, string | null] => [peer, "peer", id.lead]),
  ]);
  for (const [i, peer] of peers.entries())
    for (let k = 0; k < 4; k += 1)
      await r.call(id.lead, { action: "wake", to: peer, in_minutes: 10 + i * 10 + k, note: `n${i}-${k}` });
  const listed = await r.call(id.lead, { action: "wakes" });
  assert.equal(listed.wakes.length, 50);
  assert.equal(listed.more, true);
  const times = listed.wakes.map((w: { at: string }) => w.at);
  assert.deepEqual(times, [...times].sort());
});

test("a wake-up for a seat that is gone is refused when set", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  r.state.set(id.peer, null);
  assert.equal(
    (await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 5, note: "n" })).code,
    "RECIPIENT_GONE",
  );
});

test("a pass that stopped after the WAKE mail went out does not send it again, however long after", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 5, note: "once" });
  const store = r.engine.storeOf(id.peer)!;
  const close = store.closeWakeUp.bind(store);
  let failures = 1;
  store.closeWakeUp = (...args) => {
    if (failures-- > 0) throw new Error("the store is busy");
    return close(...args);
  };
  await r.pass(6);
  assert.equal(got(r, id.peer).length, 1);
  // past the window in which the same text counts as a repeat: only the wake-up's own key tells it
  await r.pass(10);
  assert.equal(got(r, id.peer).length, 1, "the mail made by the pass that failed stands, and is not made again");
  assert.equal(store.wakeUpsOf(id.peer, 5).length, 0, "and the wake-up is over");
});

test("one wake-up that cannot go out does not stop the others of the pass", async () => {
  const id = names("lead", "a", "b");
  const r = rig([
    [id.lead, "lead", null],
    [id.a, "peer", id.lead],
    [id.b, "peer", id.lead],
  ]);
  await r.call(id.a, { action: "wake", in_minutes: 5, note: "first" });
  await r.call(id.b, { action: "wake", in_minutes: 5, note: "second" });
  const post = r.engine.post.bind(r.engine);
  r.engine.post = async (input) => {
    if (input.to === id.a) throw new Error("the store is busy");
    return post(input);
  };
  await r.pass(6);
  assert.equal(got(r, id.b).length, 1);
  r.engine.post = post;
  await r.pass(1);
  assert.equal(got(r, id.a).length, 1, "the one that failed is tried again");
});

test("a seat above every project keeps its wake-ups in the room home's store and is woken from there", async () => {
  const id = names("hq");
  const r = rig([]);
  r.engine.rememberSeat(seatRecord(id.hq, "hq", null, { title: "[hq]" }));
  const set = await r.call(id.hq, { action: "wake", in_minutes: 30, note: "read the sweep time again" });
  assert.equal(typeof set.wake, "number");
  assert.equal(r.engine.storeOf(id.hq)!.wakeUpsOf(id.hq, 5).length, 1);
  await r.pass(31);
  assert.equal(got(r, id.hq).length, 1);
  assert.match(got(r, id.hq)[0], /subject="WAKE: read the sweep time again"/);
});

test("a seat that set wake-ups in two projects names the seat it wakes when an id is held in both", async () => {
  const id = names("hq", "one", "two");
  const first = rig([[id.one, "supervisor", id.hq]]);
  const second = rig([[id.two, "supervisor", id.hq]]);
  // one seat above both, known to each engine: it sets a wake-up in each project's store
  for (const [r, who] of [
    [first, id.one],
    [second, id.two],
  ] as const) {
    r.engine.rememberSeat(seatRecord(id.hq, "hq", null, { title: "[hq]" }));
    assert.equal(
      typeof (await r.call(id.hq, { action: "wake", to: who, in_minutes: 5, note: `for ${who}` })).wake,
      "number",
    );
  }
  const both = new MailEngine(
    hostOf({
      agents: { ref: () => ({ refresh: async () => {}, current: () => ({ status: "idle" }), deliver: delivered() }) },
    }),
    MAIL_POLICY,
    () => {},
    { mailChars: MAIL_CHARS, homeOf: (root: string) => root, rootOf: (cwd) => cwd, now: () => new Date(START) },
  );
  both.rememberSeat(seatRecord(id.hq, "hq", null, { title: "[hq]" }));
  both.rememberSeat(seatRecord(id.one, "supervisor", id.hq, { cwd: first.dir, project: first.dir }));
  both.rememberSeat(seatRecord(id.two, "supervisor", id.hq, { cwd: second.dir, project: second.dir }));
  const room = { engine: both, host: { live: async () => new Map() } } as unknown as RoomContext;
  const ask = async (args: Record<string, unknown>) => {
    try {
      return JSON.parse(await sendMail(room, id.hq, args));
    } catch (error) {
      return (JSON.parse(refused(room, id.hq, error).message) as { error: MailError }).error;
    }
  };
  const listed = (await ask({ action: "wakes" })).wakes as { id: number; seat: string }[];
  assert.equal(listed.length, 2);
  assert.equal(listed[0].id, listed[1].id, "each store counts its own ids");
  const clash = await ask({ action: "unwake", id: listed[0].id });
  assert.equal(clash.code, "INVALID_ARGUMENT");
  assert.deepEqual([...clash.fix.to].sort(), [id.one, id.two].sort());
  assert.equal((await ask({ action: "unwake", id: listed[0].id, to: id.two })).canceled, listed[0].id);
  assert.equal(((await ask({ action: "wakes" })).wakes as unknown[]).length, 1, "the other project's stays");
  both.close();
  first.engine.close();
  second.engine.close();
});

test("what wake-ups leave behind is cleared with the mail: no row of a fired, canceled or dropped one, and its events go with the prune", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  const store = r.engine.storeOf(id.lead)!;
  const raw = new DatabaseSync(join(store.folder, "mail.db"));
  const count = (sql: string) => Number((raw.prepare(sql).get() as { n: number }).n);
  await r.call(id.lead, { action: "wake", in_minutes: 5, note: "fires" });
  const canceled = await r.call(id.lead, { action: "wake", in_minutes: 6, note: "canceled" });
  await r.call(id.lead, { action: "unwake", id: canceled.wake });
  await r.call(id.peer, { action: "wake", in_minutes: 5, note: "dropped" });
  r.state.set(id.peer, null);
  await r.pass(10);
  assert.equal(count("SELECT count(*) AS n FROM wakeups"), 0);
  assert.equal(count("SELECT count(*) AS n FROM events WHERE kind LIKE 'wakeup-%'"), 6, "three set, one of each end");
  r.clock.ms += 10 * 24 * 60 * MINUTE;
  r.engine.prune(new Date(r.clock.ms).toISOString());
  assert.equal(count("SELECT count(*) AS n FROM events WHERE kind LIKE 'wakeup-%'"), 0);
  assert.equal(store.count(), 0, "the WAKE mail goes like any finished mail");
  raw.close();
});

test("a wake call a model repeats is the wake-up already waiting; a different note, setter, seat or time is another", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  const ask = { action: "wake", in_minutes: 20, note: "look at the CI run" };
  const first = await r.call(id.peer, ask);
  r.clock.ms += 30_000;
  const again = await r.call(id.peer, ask);
  assert.equal(again.wake, first.wake, "the retry gets the wake-up it already made");
  assert.equal(again.replayed, true);
  assert.equal(again.at, first.at, "and the time it already has");
  assert.equal((await r.call(id.peer, { action: "wakes" })).wakes.length, 1);

  const other = await r.call(id.peer, { ...ask, note: "look at the deploy" });
  assert.notEqual(other.wake, first.wake, "another note");
  const byLead = await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 20, note: "look at the CI run" });
  assert.notEqual(byLead.wake, first.wake, "another setter");
  const later = await r.call(id.peer, { ...ask, in_minutes: 20 + config.wake.sameWithinMinutes + 1 });
  assert.notEqual(later.wake, first.wake, "a time apart");
  const own = await r.call(id.lead, { action: "wake", in_minutes: 20, note: "look at the CI run" });
  assert.notEqual(own.wake, first.wake, "another seat");

  const day = { action: "wake", at: "2026-10-16T09:00:00Z", note: "check the deploy" };
  const a = await r.call(id.peer, day);
  assert.equal((await r.call(id.peer, day)).wake, a.wake, "an absolute time asked twice is the same time");
  await r.pass(26 * 60);
  assert.equal(got(r, id.peer).filter((text) => /check the deploy/.test(text)).length, 1, "it fired once");
});

test("a store rebuilt from its mail files keeps its pending wake-ups, and an id used before is not given again", async () => {
  for (const loss of ["gone", "damaged"] as const) {
    const id = names("lead");
    const first = rig([[id.lead, "lead", null]]);
    const kept = await first.call(id.lead, { action: "wake", in_minutes: 60, note: "check the deploy" });
    const dropped = await first.call(id.lead, { action: "wake", in_minutes: 30, note: "canceled before the loss" });
    await first.call(id.lead, { action: "unwake", id: dropped.wake });
    if (loss === "gone") loseDatabase(first);
    else {
      first.engine.close();
      writeFileSync(join(first.dir, "mail", "mail.db"), "this is no database");
      for (const suffix of ["-wal", "-shm"]) rmSync(join(first.dir, "mail", `mail.db${suffix}`), { force: true });
    }
    const next = rig([[id.lead, "lead", null]], first);
    const listed = (await next.call(id.lead, { action: "wakes" })).wakes;
    assert.deepEqual(
      listed.map((wake: { id: number; at: string; note: string }) => [wake.id, wake.at, wake.note]),
      [[kept.wake, kept.at, "check the deploy"]],
      loss,
    );
    const fresh = await next.call(id.lead, { action: "wake", in_minutes: 90, note: "after the loss" });
    assert.ok(fresh.wake > dropped.wake, `${loss}: an id that was given before is not given again`);
    await next.pass(61);
    assert.match(got(next, id.lead).join("\n"), /check the deploy/, "and it fires when its time comes");
    next.engine.close();
  }
});

test("the copy of the wake-ups follows a seat to its successor, and a copy that cannot be read is passed over", async () => {
  const id = names("lead", "old", "next");
  const seats: [string, string, string | null][] = [
    [id.lead, "lead", null],
    [id.old, "peer", id.lead],
    [id.next, "peer", id.lead],
  ];
  const first = rig(seats);
  await first.call(id.old, { action: "wake", in_minutes: 30, note: "own check" });
  await first.engine.move(id.old, id.next);
  loseDatabase(first);
  const next = rig(seats, first);
  const listed = (await next.call(id.next, { action: "wakes" })).wakes;
  assert.deepEqual(
    listed.map((wake: { note: string; seat: string }) => [wake.note, wake.seat]),
    [["own check", "you"]],
    "the wake-up is the successor's",
  );
  next.engine.close();

  writeFileSync(join(first.dir, "mail", "wakeups.json"), "{ not json");
  loseDatabase(next);
  const after = rig(seats, first);
  assert.deepEqual((await after.call(id.next, { action: "wakes" })).wakes, []);
  after.engine.close();
});

test("a pass that fires several wake-ups writes their copy once, and the copy holds what still waits", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  for (const note of ["one", "two", "three", "four"]) await r.call(id.lead, { action: "wake", in_minutes: 1, note });
  await r.call(id.lead, { action: "wake", in_minutes: 90, note: "later" });
  const copy = join(r.dir, "mail", "wakeups.json");
  const write = fs.writeFileSync;
  let copies = 0;
  fs.writeFileSync = ((...args: Parameters<typeof write>) => {
    if (String(args[0]).startsWith(copy)) copies += 1;
    return write(...args);
  }) as typeof write;
  try {
    await r.pass(2);
  } finally {
    fs.writeFileSync = write;
  }
  assert.equal(copies, 1, "one copy for the pass");
  const kept = JSON.parse(readFileSync(join(r.dir, "mail", "wakeups.json"), "utf8")) as {
    wakeups: { note: string }[];
  };
  assert.deepEqual(
    kept.wakeups.map((wake) => wake.note),
    ["later"],
  );
  r.engine.close();
});

test("a store that was not lost is never filled from the copy of its wake-ups", async () => {
  const id = names("lead");
  const first = rig([[id.lead, "lead", null]]);
  const set = await first.call(id.lead, { action: "wake", in_minutes: 60, note: "pending" });
  await first.call(id.lead, { action: "unwake", id: set.wake });
  first.engine.close();
  const copy = join(first.dir, "mail", "wakeups.json");
  writeFileSync(
    copy,
    JSON.stringify({
      after: 9,
      wakeups: [
        { id: 9, seat: id.lead, by: id.lead, at: new Date(START).toISOString(), due: first.at(60), note: "stale" },
      ],
    }),
  );
  const next = rig([[id.lead, "lead", null]], first);
  assert.deepEqual((await next.call(id.lead, { action: "wakes" })).wakes, []);
  next.engine.close();
});

test("a store rebuilt from its mail files still holds a report for its round until its time or its round comes", async () => {
  const id = names("lead", "peer");
  const seats: [string, string, string | null][] = [
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ];
  const first = rig(seats);
  const until = first.at(10);
  await first.engine.post(mail(id.lead, "REVIEW: one", { round: "r1", heldUntil: until }));
  await first.engine.post(mail(id.lead, "REVIEW: two", { round: "r1", heldUntil: until }));
  assert.deepEqual(got(first, id.lead), []);
  loseDatabase(first);

  const next = rig(seats, first);
  await next.pass(1);
  assert.deepEqual(got(next, id.lead), [], "still held after the rebuild");
  assert.deepEqual(
    next.engine
      .storeOf(id.lead)!
      .queued(id.lead)
      .map((one) => [one.round, one.heldUntil]),
    [
      ["r1", until],
      ["r1", until],
    ],
  );
  await next.pass(10);
  assert.equal(got(next, id.lead).length, 1, "one mail for the round");
  assert.match(got(next, id.lead)[0], /REVIEW: one[\s\S]*REVIEW: two/);
  next.engine.close();
});

test("held mail goes out only when its time has come: not with other mail, not by the inbox, not counted, not into a running turn", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  await r.engine.post(mail(id.lead, "REVIEW: one", { round: "r1", heldUntil: r.at(10) }));
  assert.deepEqual(
    r.engine.holding(id.lead),
    { mails: 0, oldestAt: null, later: 1, dueAt: r.at(10) },
    "held mail is not mail waiting for the seat; it is counted apart, with its time",
  );
  assert.equal(inbox(r.engine, id.lead, {}, r.clock.ms), "inbox empty", "the inbox does not hand it out");
  assert.equal(r.engine.backlog(), 1, "but it is in the room's backlog");
  assert.deepEqual(r.engine.takeHeld(id.lead, true), []);

  await r.engine.post(mail(id.lead, "rebase"));
  assert.equal(got(r, id.lead).length, 1);
  assert.match(got(r, id.lead)[0], /rebase/);
  assert.doesNotMatch(got(r, id.lead)[0], /REVIEW: one/, "it does not ride along with mail that starts a turn");
  assert.equal(r.engine.storeOf(id.lead)!.queued(id.lead).length, 1, "it still waits");

  r.clock.ms += 11 * MINUTE;
  assert.deepEqual(
    [r.engine.holding(id.lead)?.mails, r.engine.holding(id.lead)?.later],
    [1, 0],
    "counted once its time has come",
  );
  assert.match(inbox(r.engine, id.lead, {}, r.clock.ms), /REVIEW: one/, "and handed out");
});

test("a review round still reaches its Owner together: with its last report, or when its first hold runs out", async () => {
  const id = names("lead", "other");
  const r = rig([
    [id.lead, "lead", null],
    [id.other, "lead", null],
  ]);
  await r.engine.post(mail(id.lead, "REVIEW: one", { round: "r1", heldUntil: r.at(30) }));
  await r.engine.post(mail(id.lead, "REVIEW: two", { round: "r1", heldUntil: r.at(30) }));
  await r.engine.post(mail(id.other, "REVIEW: elsewhere", { round: "r9", heldUntil: r.at(30) }));
  assert.deepEqual(got(r, id.lead), []);
  await r.engine.post(mail(id.lead, "REVIEW: three", { round: "r1" }));
  assert.equal(got(r, id.lead).length, 1, "the last report brings the round");
  assert.match(got(r, id.lead)[0], /REVIEW: one[\s\S]*REVIEW: two[\s\S]*REVIEW: three/);
  assert.deepEqual(got(r, id.other), [], "another seat's round is not released with it");

  // a round whose reports were held at different times goes whole when the first of them is due
  await r.engine.post(mail(id.lead, "REVIEW: late one", { round: "r2", heldUntil: r.at(5) }));
  r.clock.ms += 2 * MINUTE;
  await r.engine.post(mail(id.lead, "REVIEW: late two", { round: "r2", heldUntil: r.at(7) }));
  await r.pass(4);
  assert.equal(got(r, id.lead).length, 2);
  assert.match(got(r, id.lead)[1], /REVIEW: late one[\s\S]*REVIEW: late two/);
  assert.deepEqual(got(r, id.other), [], "a round of another seat waits for its own time");
});

test("the inbox hands out a round whole once its first hold has run out, and nothing of it before", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  await r.engine.post(mail(id.lead, "REVIEW: one", { round: "r1", heldUntil: r.at(5) }));
  r.clock.ms += 2 * MINUTE;
  await r.engine.post(mail(id.lead, "REVIEW: two", { round: "r1", heldUntil: r.at(7) }));
  assert.equal(inbox(r.engine, id.lead, {}, r.clock.ms), "inbox empty");
  r.clock.ms += 4 * MINUTE;
  const read = inbox(r.engine, id.lead, {}, r.clock.ms);
  assert.match(read, /REVIEW: one[\s\S]*REVIEW: two/);
  assert.equal(inbox(r.engine, id.lead, {}, r.clock.ms), "inbox empty", "read once");
});

test("one store's wake-ups start at most the set number of turns in a minute, gone seats cost none, and two looks at once do not double it", async () => {
  const id = names("lead");
  const peers = Array.from({ length: config.wake.turnsPerMinute * 2 + 1 }, (_, i) => `${id.lead}-p${i}`);
  const away = [`${id.lead}-a`, `${id.lead}-b`];
  const r = rig([
    [id.lead, "lead", null],
    ...[...away, ...peers].map((p): [string, string, string | null] => [p, "peer", id.lead]),
  ]);
  for (const seat of [...away, ...peers]) await r.call(seat, { action: "wake", in_minutes: 5, note: "go" });
  for (const seat of away) r.state.set(seat, null);
  const woken = () => peers.filter((peer) => got(r, peer).length > 0).length;

  r.clock.ms += 6 * MINUTE;
  await Promise.all([r.engine.wakeDue(), r.engine.wakeDue()]);
  assert.equal(woken(), config.wake.turnsPerMinute, "one minute, however many are due");
  assert.equal(
    r.engine.storeOf(id.lead)!.wakeUpsOf(away[0], 5).length,
    0,
    "the gone seats' wake-ups were dropped on the way",
  );
  await r.pass(1);
  assert.equal(woken(), config.wake.turnsPerMinute * 2, "the rest follow in the next minutes");
  await r.pass(1);
  assert.equal(woken(), peers.length);
  for (const peer of peers) assert.equal(got(r, peer).length, 1, "each woken once");
});

test("the statements of wake-ups use their indexes, and a pass over a large store reads what is due, not what is pending", async () => {
  /** A store of `rows` pending wake-ups, one due each minute from five minutes after START. */
  const filled = (rows: number) => {
    let tick = START;
    const store = new MailStore(mkdtempSync(join(PROJECT, "wake-store-")), 2000, () => new Date((tick += 1000)));
    const raw = new DatabaseSync(join(store.folder, "mail.db"));
    const insert = raw.prepare("INSERT INTO wakeups (seat, by, at, due, note) VALUES (?, ?, ?, ?, 'n')");
    raw.exec("BEGIN");
    for (let row = 0; row < rows; row += 1)
      insert.run(
        `seat-${row % 2000}`,
        `seat-${(row + 1) % 2000}`,
        new Date(START).toISOString(),
        new Date(START + (row + 5) * MINUTE).toISOString(),
      );
    raw.exec("COMMIT");
    raw.close();
    return store;
  };
  const [few, many] = [filled(1000), filled(10_000)];
  const now = new Date(START + 60 * MINUTE).toISOString();
  few.dueWakeUps(now, config.wake.perLook);
  few.wakeUpsOf("seat-7", 20);
  few.wakeUp(5);
  few.closeWakeUp(5, "canceled");
  few.readdress("seat-8", "seat-9");
  few.addWakeUp(
    { seat: "seat-7", by: "seat-8", at: now, due: new Date(START + 99 * MINUTE).toISOString(), note: "n" },
    2 * MINUTE,
  );
  // the copy beside the database reads every pending wake-up, as it writes them all
  const scans = plansOf(few)
    .filter(({ sql }) => sql.includes("wakeups") && !sql.endsWith("FROM wakeups ORDER BY id"))
    .filter(({ plan }) => /\bSCAN (wakeups|w)\b(?! USING)/.test(plan));
  assert.deepEqual(scans, []);
  assert.equal(many.dueWakeUps(now, config.wake.perLook).length, config.wake.perLook);
  const [small, large] = await fastestInTurns(
    () => few.dueWakeUps(now, config.wake.perLook),
    () => many.dueWakeUps(now, config.wake.perLook),
    9,
  );
  assert.ok(large < small * 4, `ten times the pending wake-ups took ${(large / small).toFixed(1)} times as long`);
  few.close();
  many.close();
});

test("through the room: a seat sets a wake-up with the tool, and the room's own look wakes it when the time comes", async (t) => {
  installRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"]);
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: START });
  await withPlugin(async (paseo) => {
    const { seat } = roomSeats(paseo);
    const supervisor = await seat("sup-wake-room", "claude-supervisor", null, "[Supervisor] wake");
    const lead = await seat("lead-wake-room", "claude-lead", "sup-wake-room", "[Lead] wake");
    const mail = async (args: Record<string, unknown>) => JSON.parse(await lead.mail(args));
    const set = await mail({ action: "wake", in_minutes: 2, note: "look at the CI run" });
    assert.equal(set.at, new Date(START + 2 * MINUTE).toISOString());
    const settle = async () => {
      for (let i = 0; i < 50; i += 1) await new Promise((done) => setImmediate(done));
    };
    t.mock.timers.tick(MINUTE);
    await settle();
    assert.deepEqual(lead.inbox, [], "not yet");
    t.mock.timers.tick(MINUTE);
    await settle();
    assert.equal(lead.inbox.length, 1);
    assert.match(lead.inbox[0], /subject="WAKE: look at the CI run"/);
    assert.deepEqual(supervisor.inbox, []);
    assert.deepEqual((await mail({ action: "wakes" })).wakes, []);
  });
});

/** The line each WAKE of repeating wake-up `id` ends with, as `got` hands it: its place and the times. */
const lineOf = (text: string): string => text.match(/Wake-up #\d+ repeats: [^\n]*/)?.[0] ?? "";
const SPAN = config.wake.maxDays * 1440;

test("a repeating wake-up is due every period from when it was set, a late WAKE moving none after it, and ends at its times", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  const set = await r.call(id.lead, { action: "wake", every_minutes: 10, times: 4, note: "look at the CI run" });
  assert.equal(set.at, r.at(10), "the first one period after it was set");
  assert.deepEqual([set.every_minutes, set.times], [10, 4]);
  await r.pass(9);
  assert.deepEqual(got(r, id.lead), [], "not before its time");
  await r.pass(1);
  assert.equal(
    lineOf(got(r, id.lead)[0]),
    `Wake-up #${set.wake} repeats: this is 1 of 4; \`unwake\` #${set.wake} stops it.`,
  );
  assert.match(got(r, id.lead)[0], /subject="WAKE: look at the CI run"[^\n]*>\nlook at the CI run\n\nWake-up/);
  r.state.set(id.lead, "lost");
  await r.pass(10);
  await r.pass(2);
  assert.equal(got(r, id.lead).length, 1, "a seat that cannot be read waits");
  r.state.delete(id.lead);
  await r.pass(1);
  assert.equal(got(r, id.lead).length, 2, "the second at the first pass that reads the seat, 23 minutes in");
  await r.pass(6);
  assert.equal(got(r, id.lead).length, 2);
  await r.pass(1);
  assert.equal(got(r, id.lead).length, 3, "the third at 30 minutes, not a period after the late one");
  await r.pass(10);
  assert.equal(lineOf(got(r, id.lead)[3]), `Wake-up #${set.wake} repeats: this is 4 of 4, the last.`);
  await r.pass(30);
  assert.equal(got(r, id.lead).length, 4, "none after its times");
  assert.deepEqual((await r.call(id.lead, { action: "wakes" })).wakes, []);
  r.engine.close();
});

test("a repeating wake-up due while its seat is in a turn waits as its mail; a due time while it waits unread is passed over and not counted", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  const set = await r.call(id.lead, { action: "wake", every_minutes: 5, times: 3, note: "check the seats" });
  r.state.set(id.lead, "running");
  await r.pass(5);
  await r.pass(5);
  await r.pass(5);
  assert.deepEqual(got(r, id.lead), [], "nothing reaches a seat in its turn");
  r.state.set(id.lead, "idle");
  await r.pass(1);
  assert.equal(got(r, id.lead).length, 1, "one WAKE waited, not three");
  assert.match(lineOf(got(r, id.lead)[0]), /this is 1 of 3;/);
  await r.pass(4);
  assert.match(lineOf(got(r, id.lead)[1]), /this is 2 of 3;/, "the times passed over did not count");
  await r.pass(5);
  assert.equal(lineOf(got(r, id.lead)[2]), `Wake-up #${set.wake} repeats: this is 3 of 3, the last.`);
  r.engine.close();
});

test("a repeating wake-up ends at its days when the times passed over leave its next due time past them, its last WAKE saying so", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  const every = Math.floor(SPAN / 3);
  await r.call(id.lead, { action: "wake", every_minutes: every, times: 3, note: "look again" });
  r.state.set(id.lead, "running");
  await r.pass(every);
  await r.pass(every);
  r.state.set(id.lead, "idle");
  await r.pass(1);
  assert.match(lineOf(got(r, id.lead)[0]), /this is 1 of 3;/);
  await r.pass(every - 1);
  assert.match(lineOf(got(r, id.lead)[1]), /this is 2 of 3, the last: its \d+ days end before the next\.$/);
  await r.pass(every);
  assert.equal(got(r, id.lead).length, 2);
  assert.deepEqual((await r.call(id.lead, { action: "wakes" })).wakes, []);

  const two = Math.floor(SPAN / 2);
  await r.call(id.lead, { action: "wake", every_minutes: two, times: 2, note: "once more" });
  r.state.set(id.lead, "running");
  await r.pass(two);
  await r.pass(two);
  assert.deepEqual((await r.call(id.lead, { action: "wakes" })).wakes, [], "its next due time is past its days");
  r.state.set(id.lead, "idle");
  await r.pass(1);
  await r.pass(two);
  assert.equal(got(r, id.lead).filter((text) => /once more/.test(text)).length, 1);
  r.engine.close();
});

test("a repeating wake-up goes on after a restart from what the store holds, one WAKE for the time it was down", async () => {
  const id = names("lead");
  const first = rig([[id.lead, "lead", null]]);
  await first.call(id.lead, { action: "wake", every_minutes: 10, times: 5, note: "check the deploy" });
  await first.pass(10);
  first.engine.close();
  first.clock.ms += 55 * MINUTE;
  const next = rig([[id.lead, "lead", null]], first);
  await next.look();
  assert.equal(got(next, id.lead).length, 1, "one for the five due times missed");
  assert.match(lineOf(got(next, id.lead)[0]), /this is 2 of 5;/);
  await next.pass(4);
  assert.equal(got(next, id.lead).length, 1);
  await next.pass(1);
  assert.match(
    lineOf(got(next, id.lead)[1]),
    /this is 3 of 5;/,
    "the next due time after the restart, on its own clock",
  );
  next.engine.close();
});

test("a repeating wake-up is asked with a period of at least the shortest and a whole number of times within its days, and for the caller alone", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  const least = config.wake.minMinutes;
  const ask = (more: Record<string, unknown>) => r.call(id.lead, { action: "wake", note: "look", ...more });
  const code = async (more: Record<string, unknown>) => (await ask(more)).code;
  assert.equal(await code({ every_minutes: least - 1, times: 2 }), "INVALID_ARGUMENT");
  assert.match((await ask({ every_minutes: SPAN + 1, times: 1 })).message, new RegExp(`to ${SPAN},`));
  for (const every_minutes of [least + 0.5, "5.5"])
    assert.equal(await code({ every_minutes, times: 2 }), "INVALID_ARGUMENT", "a period is a whole number of minutes");
  for (const times of [0, 1.5, "two"]) assert.equal(await code({ every_minutes: least, times }), "INVALID_ARGUMENT");
  assert.equal(await code({ every_minutes: least }), "INVALID_ARGUMENT");
  assert.equal(await code({ times: 2 }), "INVALID_ARGUMENT");
  const timesOnce = await ask({ times: 2, in_minutes: 30 });
  assert.equal(timesOnce.code, "INVALID_ARGUMENT", "`times` is never dropped from a call");
  assert.match(timesOnce.message, /^`times` set/, "the refusal names what the caller gave");
  assert.equal(await code({ every_minutes: least, times: 2, in_minutes: 30 }), "INVALID_ARGUMENT");
  assert.equal(await code({ every_minutes: least, times: 2, at: r.at(60) }), "INVALID_ARGUMENT");
  const fits = Math.floor(SPAN / 60);
  const over = await ask({ every_minutes: 60, times: fits + 1 });
  assert.equal(over.code, "INVALID_ARGUMENT");
  assert.deepEqual(over.fix, { times: fits });
  const other = await ask({ to: id.peer, every_minutes: least, times: 2 });
  assert.equal(other.code, "INVALID_ARGUMENT");
  assert.match(other.message, /one's own/);
  assert.deepEqual((await r.call(id.peer, { action: "wakes" })).wakes, []);
  assert.equal(typeof (await ask({ every_minutes: 60, times: fits })).wake, "number");
  assert.equal(typeof (await ask({ to: id.lead, every_minutes: least, times: 2, note: "mine" })).wake, "number");
  r.engine.close();
});

test("however many wake-ups a seat holds, each is kept, the same call again is the one waiting, and wakes lists a bounded number", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  const first = await r.call(id.lead, { action: "wake", every_minutes: 20, times: 3, note: "look" });
  const again = await r.call(id.lead, { action: "wake", every_minutes: 20, times: 3, note: "look" });
  assert.deepEqual([again.wake, again.replayed], [first.wake, true]);
  const once = await r.call(id.lead, { action: "wake", in_minutes: 20, note: "look" });
  assert.notEqual(once.wake, first.wake, "a wake-up set once at the same time is another");
  const shown = 50;
  for (let n = 0; n < shown; n += 1) {
    const repeat = await r.call(id.lead, { action: "wake", every_minutes: 60 + n, times: 2, note: `repeat ${n}` });
    const single = await r.call(id.lead, { action: "wake", in_minutes: 60 + n, note: `once ${n}` });
    assert.deepEqual([typeof repeat.wake, typeof single.wake], ["number", "number"]);
  }
  const listed = await r.call(id.lead, { action: "wakes" });
  assert.deepEqual([listed.wakes.length, listed.more], [shown, true]);
  const look = listed.wakes.find((wake: { id: number }) => wake.id === first.wake);
  assert.deepEqual([look.every_minutes, look.left], [20, 3]);
  await r.pass(20);
  const after = (await r.call(id.lead, { action: "wakes" })).wakes.find(
    (wake: { id: number }) => wake.id === first.wake,
  );
  assert.deepEqual([after.left, after.at], [2, r.at(20)]);
  r.engine.close();
});

test("repeating wake-ups due in one minute start at most the set number of turns a minute, the rest in the minutes after, and a look reads no more seats than it reads due and wakes", async () => {
  const id = names("lead");
  const peers = Array.from(
    { length: config.wake.perLook + config.wake.turnsPerMinute + 5 },
    (_, i) => `${id.lead}-r${i}`,
  );
  const r = rig([
    [id.lead, "lead", null],
    ...peers.map((peer): [string, string, string | null] => [peer, "peer", id.lead]),
  ]);
  for (const peer of peers) await r.call(peer, { action: "wake", every_minutes: 30, times: 1, note: "go" });
  const woken = () => peers.filter((peer) => got(r, peer).length > 0).length;
  r.clock.ms += 30 * MINUTE;
  let before = 0;
  for (let pass = 0; woken() < peers.length; pass += 1) {
    assert.ok(pass < peers.length, "every one comes");
    const reads = r.reads.n;
    await (pass === 0 ? r.look() : r.pass(1));
    const most = config.wake.perLook + config.wake.turnsPerMinute;
    assert.ok(
      r.reads.n - reads <= most,
      `pass ${pass} read ${r.reads.n - reads} seats: the due it reads and those it wakes`,
    );
    assert.equal(woken() - before, Math.min(config.wake.turnsPerMinute, peers.length - before), `pass ${pass}`);
    before = woken();
  }
  for (const peer of peers) assert.equal(got(r, peer).length, 1, "each woken once");
  r.engine.close();
});

test("unwake ends a repeating wake-up before or after a WAKE of it, withdrawing one still unread", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  const before = await r.call(id.lead, { action: "wake", every_minutes: 5, times: 3, note: "before" });
  assert.equal((await r.call(id.lead, { action: "unwake", id: before.wake })).canceled, before.wake);
  const unread = await r.call(id.lead, { action: "wake", every_minutes: 5, times: 3, note: "unread" });
  const read = await r.call(id.lead, { action: "wake", every_minutes: 7, times: 3, note: "read" });
  r.state.set(id.lead, "running");
  await r.pass(5);
  const gone = await r.call(id.lead, { action: "unwake", id: unread.wake });
  assert.equal(gone.canceled, unread.wake);
  assert.match(gone.note, /withdrawn unread/);
  r.state.set(id.lead, "idle");
  await r.pass(2);
  assert.deepEqual(
    got(r, id.lead).map((text) => text.match(/subject="WAKE: (\w+)/)?.[1]),
    ["read"],
  );
  assert.equal((await r.call(id.lead, { action: "unwake", id: read.wake })).canceled, read.wake);
  await r.pass(30);
  assert.equal(got(r, id.lead).length, 1);
  assert.equal((await r.call(id.lead, { action: "unwake", id: unread.wake })).code, "UNKNOWN_WAKE");
  assert.deepEqual((await r.call(id.lead, { action: "wakes" })).wakes, []);
  r.engine.close();
});

test("unwake by a seat that neither set a wake-up nor is woken by it withdraws none of its WAKEs waiting unread", async () => {
  const id = names("lead", "other");
  const r = rig([
    [id.lead, "lead", null],
    [id.other, "lead", null],
  ]);
  const repeat = await r.call(id.lead, { action: "wake", every_minutes: 5, times: 3, note: "repeat" });
  const once = await r.call(id.lead, { action: "wake", in_minutes: 5, note: "once" });
  r.state.set(id.lead, "running");
  await r.pass(5);
  for (const wake of [repeat.wake, once.wake])
    assert.equal((await r.call(id.other, { action: "unwake", id: wake })).code, "UNKNOWN_WAKE");
  r.state.set(id.lead, "idle");
  await r.pass(1);
  const woke = got(r, id.lead).flatMap((text) => [...text.matchAll(/subject="WAKE: (\w+)/g)].map((m) => m[1]));
  assert.deepEqual(woke.sort(), ["once", "repeat"]);
  r.engine.close();
});

test("a store rebuilt from its copy has a repeating wake-up at the due time it moved to when it passed one over", async () => {
  const id = names("lead");
  const first = rig([[id.lead, "lead", null]]);
  await first.call(id.lead, { action: "wake", every_minutes: 5, times: 3, note: "look" });
  first.state.set(id.lead, "running");
  await first.pass(5);
  await first.pass(5);
  loseDatabase(first);
  const next = rig([[id.lead, "lead", null]], first);
  const [listed] = (await next.call(id.lead, { action: "wakes" })).wakes;
  assert.deepEqual([listed.at, listed.left], [next.at(5), 2]);
  next.engine.close();
});

test("a repeating wake-up is dropped with its seat, and follows a seat to its successor, its count with it", async () => {
  const id = names("lead", "old", "next");
  const r = rig([
    [id.lead, "lead", null],
    [id.old, "lead", null],
    [id.next, "lead", null],
  ]);
  await r.call(id.lead, { action: "wake", every_minutes: 5, times: 3, note: "dropped" });
  await r.call(id.old, { action: "wake", every_minutes: 5, times: 3, note: "carried" });
  r.state.set(id.lead, null);
  await r.pass(5);
  assert.deepEqual(got(r, id.lead), []);
  assert.deepEqual(r.engine.storeOf(id.lead)!.wakeUpsOf(id.lead, 5), []);
  await r.engine.move(id.old, id.next);
  r.state.set(id.old, null);
  await r.pass(5);
  const counts = (seat: string) => got(r, seat).map((text) => lineOf(text).match(/\d of 3/)?.[0]);
  assert.deepEqual([counts(id.old), counts(id.next)], [["1 of 3"], ["2 of 3"]]);
  r.engine.close();
});

test("a store rebuilt from its copy keeps a repeating wake-up and its count; a copy without them holds wake-ups set once", async () => {
  const id = names("lead");
  const first = rig([[id.lead, "lead", null]]);
  await first.call(id.lead, { action: "wake", every_minutes: 10, times: 3, note: "check" });
  await first.pass(10);
  loseDatabase(first);
  const next = rig([[id.lead, "lead", null]], first);
  const [listed] = (await next.call(id.lead, { action: "wakes" })).wakes;
  assert.deepEqual([listed.every_minutes, listed.left, listed.at], [10, 2, next.at(10)]);
  await next.pass(10);
  assert.match(lineOf(got(next, id.lead)[0]), /this is 2 of 3;/);

  const file = join(first.dir, "mail", "wakeups.json");
  const copy = JSON.parse(readFileSync(file, "utf8")) as { wakeups: Record<string, unknown>[] };
  writeFileSync(file, JSON.stringify({ ...copy, wakeups: copy.wakeups.map(({ repeat: _, ...wake }) => wake) }));
  loseDatabase(next);
  const old = rig([[id.lead, "lead", null]], first);
  const [plain] = (await old.call(id.lead, { action: "wakes" })).wakes;
  assert.equal(plain.every_minutes, undefined);
  await old.pass(10);
  await old.pass(10);
  assert.equal(got(old, id.lead).length, 1, "it fires once");
  assert.equal(lineOf(got(old, id.lead)[0]), "");
  old.engine.close();

  const malformed = [
    { every: 0, times: 3, fired: 0 },
    { every: 10, times: 0, fired: 0 },
    { every: 10, times: 3, fired: -1 },
    { every: 10, times: 3, fired: 3 },
    { every: "10", times: 3, fired: 0 },
  ];
  for (const repeat of malformed) {
    const one = rig([[id.lead, "lead", null]], first);
    await one.call(id.lead, { action: "wake", every_minutes: 10, times: 3, note: "malformed" });
    const held = JSON.parse(readFileSync(file, "utf8")) as { wakeups: Record<string, unknown>[] };
    writeFileSync(file, JSON.stringify({ ...held, wakeups: held.wakeups.map((wake) => ({ ...wake, repeat })) }));
    loseDatabase(one);
    const back = rig([[id.lead, "lead", null]], first);
    const [read] = (await back.call(id.lead, { action: "wakes" })).wakes;
    assert.deepEqual([read.note, read.every_minutes], ["malformed", undefined], JSON.stringify(repeat));
    await back.call(id.lead, { action: "unwake", id: read.id });
    back.engine.close();
  }
});

test("the copy beside the database holds every wake-up waiting, however many, and a rebuilt store has them all back", async () => {
  const id = names("lead");
  const first = rig([[id.lead, "lead", null]]);
  const many = 300;
  for (let n = 0; n < many; n += 1)
    await first.call(
      id.lead,
      n % 2
        ? { action: "wake", in_minutes: 30 + n, note: `once ${n}` }
        : { action: "wake", every_minutes: 30 + n, times: 2, note: `repeat ${n}` },
    );
  loseDatabase(first);
  const next = rig([[id.lead, "lead", null]], first);
  const back = next.engine.storeOf(id.lead)!.wakeUpsOf(id.lead, many + 1);
  assert.equal(back.length, many);
  assert.equal(back.filter((wake) => wake.repeat).length, many / 2);
  next.engine.close();
});

test("a one-minute repeating wake-up on a clock that moves inside a pass sends each WAKE once, numbered once, whatever the pass's offset from its due times", async () => {
  // a second passes at each read of the clock, so a due time falls between two reads of one pass at one of these offsets; the passes start a second earlier each time, until each has sent what is due before the next due time; one seat throughout keeps the reads before them the same
  const step = 1000;
  const id = names("lead");
  for (let offset = MINUTE - step, crosses = true; crosses; offset -= step) {
    assert.ok(offset >= 0, "every pass ends before the next due time at some offset");
    crosses = false;
    const r = rig([[id.lead, "lead", null]]);
    const set = await r.call(id.lead, { action: "wake", every_minutes: 1, times: 3, note: "race" });
    // the first look opens every store of the room, which reads the clock once a store
    await r.look();
    r.clock.step = step;
    for (let pass = 0; pass < 8; pass += 1) {
      const due = Date.parse(set.at) + pass * MINUTE;
      r.clock.ms = due + offset;
      await r.engine.wakeDue();
      crosses ||= r.clock.ms >= due + MINUTE;
      await r.engine.sweep();
    }
    assert.ok(crosses || offset < MINUTE - step, "a pass that starts a second before a due time reaches it");
    const counts = got(r, id.lead).map((text) => lineOf(text).match(/\d of 3/)?.[0]);
    assert.deepEqual(counts, ["1 of 3", "2 of 3", "3 of 3"], `offset ${offset} ms`);
    assert.deepEqual((await r.call(id.lead, { action: "wakes" })).wakes, [], `offset ${offset} ms: over at its times`);
    r.engine.close();
  }
});

test("a repeating wake-up whose pass stopped between its WAKE and the row's update sends no second WAKE and counts that one", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  await r.call(id.lead, { action: "wake", every_minutes: 5, times: 3, note: "once each" });
  const store = r.engine.storeOf(id.lead)!;
  const update = store.repeatWakeUp.bind(store);
  let failures = 1;
  store.repeatWakeUp = (...args) => {
    if (failures-- > 0) throw new Error("the store is busy");
    return update(...args);
  };
  await r.pass(5);
  await r.pass(1);
  assert.deepEqual(
    got(r, id.lead).map((text) => lineOf(text).match(/\d of 3/)?.[0]),
    ["1 of 3"],
    "the WAKE the stopped pass sent stands, and is not sent again",
  );
  await r.pass(4);
  await r.pass(5);
  assert.deepEqual(
    got(r, id.lead).map((text) => lineOf(text).match(/\d of 3/)?.[0]),
    ["1 of 3", "2 of 3", "3 of 3"],
  );
  r.engine.close();
});

test("no WAKE of a repeating wake-up comes past its days, however the clock moves inside the pass that sends one before them", async () => {
  // a second passes at each read of the clock; the pass starts a second earlier each time, until its whole span is before the days' end; one seat throughout keeps the reads of a pass the same
  const step = 1000;
  const every = SPAN / 2;
  const id = names("lead");
  for (let offset = -step, before = false; !before; offset -= step) {
    assert.ok(offset > -15 * MINUTE, "a pass ends before its days at some offset");
    const r = rig([[id.lead, "lead", null]]);
    const set = await r.call(id.lead, { action: "wake", every_minutes: every, times: 2, note: "late" });
    const horizon = Date.parse(set.at) + every * MINUTE;
    r.clock.step = step;
    r.clock.ms = horizon + offset;
    await r.look();
    const kept = (await r.call(id.lead, { action: "wakes" })).wakes.map((wake: { at: string }) => Date.parse(wake.at));
    assert.ok(
      kept.every((at: number) => at <= horizon),
      `offset ${offset} ms: no due time kept past its days`,
    );
    before = kept.includes(horizon);
    r.clock.ms = horizon + 30_000;
    await r.look();
    const sent = got(r, id.lead).length;
    assert.deepEqual((await r.call(id.lead, { action: "wakes" })).wakes, [], `offset ${offset} ms: over at its days`);
    r.clock.ms = horizon + every * MINUTE + 1;
    await r.look();
    assert.equal(got(r, id.lead).length, sent, `offset ${offset} ms: none after its days`);
    r.engine.close();
  }
});

test("a look reads no store while no wake-up is due, and each change of a store's wake-ups keeps it so: each is sent at the look at its time", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  const calls = () => storeStats().reduce((n, store) => n + store.calls, 0);
  /** Looks every ten seconds from a second after now until just before `until`, and no store is read. */
  const idle = async (until: number, after: string) => {
    const before = calls();
    for (r.clock.ms += 1000; r.clock.ms < until; r.clock.ms += 10_000) await r.engine.wakeDue();
    assert.equal(calls(), before, `a look read a store with none due, after a wake-up was ${after}`);
  };
  const wakes = (seat: string) => got(r, seat).length;
  await r.engine.wakeDue();
  const once = await r.call(id.peer, { action: "wake", in_minutes: 5, note: "once" });
  const far = await r.call(id.lead, { action: "wake", in_minutes: 60, note: "far" });
  await idle(Date.parse(once.at), "set");
  r.clock.ms = Date.parse(once.at);
  await r.engine.wakeDue();
  assert.equal(wakes(id.peer), 1, "sent at the look at its time");
  await idle(Date.parse(once.at) + 5 * MINUTE, "sent");
  const every = await r.call(id.lead, { action: "wake", every_minutes: 10, times: 2, note: "again" });
  await r.call(id.lead, { action: "unwake", id: far.wake });
  await idle(Date.parse(every.at), "canceled");
  r.clock.ms = Date.parse(every.at);
  await r.engine.wakeDue();
  assert.equal(wakes(id.lead), 1);
  await idle(Date.parse(every.at) + 10 * MINUTE, "repeated");
  r.clock.ms = Date.parse(every.at) + 10 * MINUTE;
  await r.engine.wakeDue();
  assert.equal(wakes(id.lead), 2, "the next of the repeat at the look at its time");
  await idle(Date.parse(every.at) + 60 * MINUTE, "over");
  r.engine.close();
});

test("fifty wake-ups set for one second start no more than the set number of turns in any sixty seconds, and all go out, oldest first, in the minutes after", async () => {
  const id = names("lead");
  const peers = Array.from({ length: 50 }, (_, i) => `${id.lead}-c${i}`);
  const r = rig([
    [id.lead, "lead", null],
    ...peers.map((peer): [string, string, string | null] => [peer, "peer", id.lead]),
  ]);
  r.clock.ms += 30_000;
  for (const peer of peers) await r.call(peer, { action: "wake", in_minutes: 5, note: "all at once" });
  const sent: { peer: string; at: number }[] = [];
  const due = r.clock.ms + 5 * MINUTE;
  const reads = r.reads.n;
  for (r.clock.ms = due; sent.length < peers.length; r.clock.ms += 1000) {
    assert.ok(r.clock.ms < due + 15 * MINUTE, "every one goes");
    await r.engine.wakeDue();
    for (const peer of peers)
      if (got(r, peer).length > 0 && !sent.some((one) => one.peer === peer)) sent.push({ peer, at: r.clock.ms });
  }
  for (const { at } of sent) {
    const within = sent.filter((one) => one.at >= at && one.at < at + MINUTE).length;
    assert.ok(within <= config.wake.turnsPerMinute, `${within} turns started in the sixty seconds from ${at - due} ms`);
  }
  assert.deepEqual(
    sent.map((one) => one.peer),
    peers,
    "oldest first",
  );
  const minutes = Math.ceil(peers.length / config.wake.turnsPerMinute);
  assert.ok(
    r.reads.n - reads <= minutes * peers.length,
    `${r.reads.n - reads} reads of a seat: a look reads none while its minute's turns are spent`,
  );
  for (const peer of peers) assert.equal(got(r, peer).length, 1, "each woken once");
  r.engine.close();
});

test("a wake-up the look cannot settle, its seat unreadable or its work failing, is looked at again a minute later, not each second", async () => {
  const id = names("lead", "lost", "busy");
  const r = rig([
    [id.lead, "lead", null],
    [id.lost, "peer", id.lead],
    [id.busy, "peer", id.lead],
  ]);
  const lost = await r.call(id.lost, { action: "wake", in_minutes: 5, note: "read me when the app answers" });
  const busy = await r.call(id.busy, { action: "wake", in_minutes: 5, note: "send me when the store can" });
  r.state.set(id.lost, "lost");
  const store = r.engine.storeOf(id.busy)!;
  const byKey = store.byKey.bind(store);
  store.byKey = (sender, key, since) => {
    if (key === `wake-${busy.wake}`) throw new Error("the store is busy");
    return byKey(sender, key, since);
  };
  const failed = () => r.logs.filter((line) => line.includes("the store is busy")).length;
  const due = Date.parse(lost.at);
  const reads = r.reads.n;
  for (r.clock.ms = due; r.clock.ms < due + MINUTE; r.clock.ms += 1000) await r.engine.wakeDue();
  assert.equal(r.reads.n - reads, 2, "each seat read once in the minute");
  assert.equal(failed(), 1, "the failure said once in the minute");
  await r.engine.wakeDue();
  assert.equal(r.reads.n - reads, 4, "both looked at again a minute later");
  assert.equal(failed(), 2);
  r.state.delete(id.lost);
  store.byKey = byKey;
  r.clock.ms += MINUTE;
  await r.engine.wakeDue();
  assert.equal(got(r, id.lost).length, 1);
  assert.equal(got(r, id.busy).length, 1);
  r.engine.close();
});

test("a wake-up that fell due while the room was down is sent once, at the first look of the room started again", async () => {
  const id = names("lead");
  const first = rig([[id.lead, "lead", null]]);
  await first.call(id.lead, { action: "wake", in_minutes: 5, note: "while down" });
  first.engine.close();
  first.clock.ms += 6 * MINUTE;
  const next = rig([[id.lead, "lead", null]], first);
  await next.engine.wakeDue();
  assert.equal(got(next, id.lead).length, 1, "at the first look");
  next.clock.ms += 1000;
  await next.engine.wakeDue();
  assert.equal(got(next, id.lead).length, 1, "once");
  next.engine.close();
});

test("a wake-up set to come before the soonest one its store already holds is sent at its own time", async () => {
  const id = names("lead");
  const r = rig([[id.lead, "lead", null]]);
  await r.call(id.lead, { action: "wake", in_minutes: 60, note: "later" });
  const sooner = await r.call(id.lead, { action: "wake", in_minutes: 5, note: "sooner" });
  r.clock.ms = Date.parse(sooner.at);
  await r.engine.wakeDue();
  assert.equal(got(r, id.lead).length, 1, "at its own time");
  assert.match(got(r, id.lead)[0], /subject="WAKE: sooner"/);
  r.engine.close();
});

test("a wake-up held for a minute in one project's store holds back no wake-up of the same id in another's", async () => {
  const id = names("lead", "other");
  const r = rig([[id.lead, "lead", null]]);
  const elsewhere = mkdtempSync(join(PROJECT, "wake-"));
  r.engine.rememberSeat(seatRecord(id.other, "lead", null, { cwd: elsewhere, project: elsewhere }));
  const held = r.engine.setWakeUp(id.lead, id.lead, { inMinutes: 5, note: "the app cannot read me" });
  const other = r.engine.setWakeUp(id.other, id.other, { inMinutes: 5, note: "send me" });
  assert.equal(held.wake.id, other.wake.id, "each store gives its own ids");
  assert.notEqual(r.engine.storeOf(id.lead), r.engine.storeOf(id.other));
  r.state.set(id.lead, "lost");
  r.clock.ms = Date.parse(held.wake.due);
  await r.engine.wakeDue();
  assert.equal(got(r, id.other).length, 1, "sent at the look at its time");
  assert.deepEqual(got(r, id.lead), []);
  r.engine.close();
});

test("a store whose due wake-ups cannot be read is looked at again a minute later, said once, and holds back no other store's wake-ups", async () => {
  const id = names("lead", "other");
  const r = rig([[id.lead, "lead", null]]);
  const elsewhere = mkdtempSync(join(PROJECT, "wake-"));
  r.engine.rememberSeat(seatRecord(id.other, "lead", null, { cwd: elsewhere, project: elsewhere }));
  const waits = r.engine.setWakeUp(id.lead, id.lead, { inMinutes: 5, note: "wait for my store" });
  r.clock.ms += 30_000;
  const other = r.engine.setWakeUp(id.other, id.other, { inMinutes: 5, note: "send me" });
  const store = r.engine.storeOf(id.lead)!;
  const due = store.dueWakeUps.bind(store);
  store.dueWakeUps = () => {
    throw new Error("disk I/O error");
  };
  const failed = Date.parse(waits.wake.due);
  for (r.clock.ms = failed; r.clock.ms < failed + MINUTE; r.clock.ms += 1000) {
    await r.engine.wakeDue();
    if (r.clock.ms === Date.parse(other.wake.due))
      assert.equal(got(r, id.other).length, 1, "the other store's wake-up at the look at its time");
  }
  assert.equal(r.logs.filter((line) => line.includes("disk I/O error")).length, 1, "said once in the minute");
  assert.deepEqual(got(r, id.lead), []);
  store.dueWakeUps = due;
  await r.engine.wakeDue();
  assert.equal(got(r, id.lead).length, 1, "what waited is sent once the store reads again, a minute later");
  r.engine.close();
});

test("a wake-up's note is held as a mail's body: a long one is its WAKE's body whole, and one past a body's length, or past what a seat told nothing of the room reads whole, is refused in the mail's words", async () => {
  const id = names("lead", "peer");
  const r = rig([
    [id.lead, "lead", null],
    [id.peer, "peer", id.lead],
  ]);
  const store = r.engine.storeOf(id.lead)!;
  for (const chars of [2_000, config.bodyChars]) {
    const note = `${chars} characters `.padEnd(chars, "x");
    const set = await r.call(id.lead, { action: "wake", in_minutes: 5, note });
    assert.ok(set.wake > 0, `${chars}: set`);
    await r.pass(5);
    const body = store.byKey("room", `wake-${set.wake}`, new Date(0).toISOString())?.message.body;
    assert.equal(body, note, `${chars}: the WAKE's body is the note whole`);
  }
  const asNote = (message: string) => message.replace("the body", "the note").replace("in files", "in the note");
  const over = "x".repeat(config.bodyChars + 1);
  const mail = await r.call(id.lead, { to: id.peer, subject: "long", body: over });
  const note = await r.call(id.lead, { action: "wake", in_minutes: 5, note: over });
  assert.equal(note.code, "INVALID_ARGUMENT");
  assert.equal(note.message, asNote(mail.message), "past a body's length");
  const whole = "y".repeat(MAIL_CHARS + 1);
  const toPeer = await r.call(id.lead, { to: id.peer, subject: "long", body: whole });
  const forPeer = await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 5, note: whole });
  assert.equal(forPeer.code, "INVALID_ARGUMENT");
  assert.equal(forPeer.message, asNote(toPeer.message), "past what the Peer reads whole");
  const fits = "z".repeat(MAIL_CHARS);
  assert.ok((await r.call(id.lead, { action: "wake", to: id.peer, in_minutes: 5, note: fits })).wake > 0);
  await r.pass(5);
  assert.ok(got(r, id.peer).at(-1)?.includes(fits), "the Peer is handed the note whole");
  r.engine.close();
});
