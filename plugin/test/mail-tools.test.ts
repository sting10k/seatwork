import { deferred, MAIL_CHARS, PROJECT, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { MailError } from "../server/coordination/address";
import type { EngineOptions, MailEngine } from "../server/coordination/engine";
import { scratchOf } from "./support/scratch";
import { Collector, KEEP_LOG_DAYS } from "../server/gc";
import { sendMail } from "../server/room/mail-tools";
import { openSeatsText } from "../server/room/tools";
import { Rounds, SeatRounds } from "../server/orchestration/rounds";
import mailConfig from "../shared/mail.json";
import {
  atBound,
  delivered,
  engineOver,
  IDLE,
  mailRoom,
  namesOf,
  openList,
  seatRecord,
  turnBegins,
} from "./support/mail";
import type { LiveSeat } from "../server/host";

shipSql();

/** Seat ids no other test of this file uses: every engine here shares the room home's store. */
const names = <T extends string>(...roles: T[]) => namesOf("tools", ...roles);

const seat = (agentId: string, role: string, parent: string | null, title?: string) =>
  seatRecord(agentId, role, parent, title ? { title } : {});

/** Task keys of seats none of which took another's place. */
const taskKeys = { of: (seat: string) => seat, before: () => [] };

/** A room with a mail engine over these agents; its host lists `open` (or fails) and counts the lists it gives. */
function roomOf(handles: Record<string, object>, open: string[] | Error, options: Partial<EngineOptions> = {}) {
  const engine = engineOver(handles, options);
  const asked = { live: 0 };
  const live = async () => {
    asked.live += 1;
    if (open instanceof Error) throw open;
    return openList(open)();
  };
  // the app's config holds a provider for each seat the room knows
  const configuredProviders = async () => new Set(engine.allSeats().map((seat) => seat.provider));
  return { room: mailRoom(engine, { host: { live, configuredProviders }, taskKeys }), engine, asked };
}

/** A supervisor, its lead and the lead's peers, the seats all registered. */
function tree(engine: MailEngine, id: Record<string, string>, peers: [string, string?][]) {
  engine.rememberSeat(seat(id.boss, "supervisor", null));
  engine.rememberSeat(seat(id.lead, "lead", id.boss));
  for (const [peer, title] of peers) engine.rememberSeat(seat(peer, "peer", id.lead, title));
}

const note = { subject: "start", body: "Go.", needs: "nothing" };
const refusedWith = (run: Promise<string>) =>
  run.then(
    () => assert.fail("the mail was sent"),
    (error: MailError) => error,
  );
const label = (agentId: string, role: string, title: string) => `${agentId} (${role} ${agentId.slice(0, 8)}: ${title})`;

test("a mail by a whole id, to the owner, as an answer, or without `to` from a seat with none under it needs no list of open seats, nor does a stop order refused for going to two seats", async () => {
  const id = names("lead", "peer", "boss");
  const { room, engine, asked } = roomOf({ [id.lead]: IDLE, [id.peer]: IDLE, [id.boss]: IDLE }, [
    id.boss,
    id.lead,
    id.peer,
  ]);
  tree(engine, id, [[id.peer]]);

  const sent = JSON.parse(await sendMail(room, id.lead, { ...note, to: id.peer, cc: [id.boss] }));
  assert.equal(sent.state, "delivered");
  await sendMail(room, id.peer, { signal: "NOTED", subject: "started", body: "Started.", to: "owner" });
  await sendMail(room, id.peer, { signal: "NOTED", subject: "again", body: "Still on it.", reply_to: sent.sent });
  await sendMail(room, id.peer, { signal: "NOTED", subject: "and again", body: "Nearly there." });
  const twice = await refusedWith(
    sendMail(room, id.boss, { signal: "STOP", subject: "halt", body: "Stop.", to: [id.lead, id.peer] }),
  );
  assert.equal(twice.code, "STOP_GOES_DOWN");
  assert.equal(asked.live, 0);
});

test("a mail with no signal is plain, headed by the seat's words; one with a signal its route offers is headed by it, read as the signal whatever the subject says; one off its route is refused before anything is sent", async () => {
  const id = names("lead", "peer", "boss");
  const { room, engine } = roomOf({ [id.lead]: IDLE, [id.peer]: IDLE, [id.boss]: IDLE }, [id.lead, id.peer]);
  tree(engine, id, [[id.peer]]);
  const store = () => engine.storeOf(id.peer, false)?.received(id.peer, 5, new Date().toISOString()) ?? [];
  const offRoute = await refusedWith(
    sendMail(room, id.lead, { to: id.peer, signal: "DONE", subject: "start", body: "Go." }),
  );
  assert.deepEqual([offRoute.code, offRoute.fix], ["SIGNAL_OFF_ROUTE", { signal: ["ACCEPT", "REJECT", "STOP"] }]);
  assert.equal(store().length, 0, "nothing was sent");
  const plain = JSON.parse(await sendMail(room, id.lead, { to: id.peer, subject: "start", body: "Go." }));
  const signed = JSON.parse(
    await sendMail(room, id.lead, {
      to: id.peer,
      signal: "REJECT",
      subject: "STOP: the old plan",
      body: "It changed.",
    }),
  );
  const [second, first] = store();
  assert.deepEqual([first.id, first.signal, first.subject], [plain.sent, "", "start"]);
  assert.deepEqual([second.id, second.signal, second.subject], [signed.sent, "REJECT", "REJECT: STOP: the old plan"]);
});

test("a subject carries its signal once: words that begin with it, alone or before a colon, however often, get none added; words that name it later, or begin with another signal, are kept as written", async () => {
  const id = names("lead", "peer", "boss");
  const { room, engine } = roomOf({ [id.lead]: IDLE, [id.peer]: IDLE, [id.boss]: IDLE }, [id.lead, id.peer]);
  tree(engine, id, [[id.peer]]);
  const subjects: Record<string, string> = {};
  for (const [signal, words] of [
    ["REJECT", "REJECT: REJECT : abc1 fails its test"],
    ["REJECT", "REJECT"],
    ["REJECT", "the REJECT: path"],
    ["REJECT", "STOP: the old plan"],
    ["REJECT", "REJECTED twice"],
    ["STOP", "STOP: STOP: wrong branch"],
    ["", ": no signal, kept as written"],
  ]) {
    const { sent } = JSON.parse(await sendMail(room, id.lead, { to: id.peer, signal, subject: words, body: words }));
    subjects[words] = engine.storeOf(id.peer, false)!.get(sent)!.subject;
  }
  assert.deepEqual(subjects, {
    "REJECT: REJECT : abc1 fails its test": "REJECT: abc1 fails its test",
    REJECT: "REJECT",
    "the REJECT: path": "REJECT: the REJECT: path",
    "STOP: the old plan": "REJECT: STOP: the old plan",
    "REJECTED twice": "REJECT: REJECTED twice",
    "STOP: STOP: wrong branch": "STOP: wrong branch",
    ": no signal, kept as written": ": no signal, kept as written",
  });
});

test("a mail that gives no body is refused before anything is sent; only the wake-up actions go without one", async () => {
  const id = names("lead", "peer", "boss");
  const { room, engine, asked } = roomOf({ [id.lead]: IDLE, [id.peer]: IDLE, [id.boss]: IDLE }, [id.lead, id.peer]);
  tree(engine, id, [[id.peer]]);
  const bodiless = await refusedWith(sendMail(room, id.lead, { subject: "start", to: id.peer }));
  assert.equal(bodiless.code, "INVALID_ARGUMENT");
  assert.match(bodiless.message, /`body`/);
  assert.equal(asked.live, 0);
  assert.ok(JSON.parse(await sendMail(room, id.lead, { action: "wakes" })).wakes);
});

test("the receipt says whether the mail was delivered or is held until the recipient can take it", async () => {
  const id = names("lead", "busy", "boss");
  const { room, engine } = roomOf({ [id.lead]: IDLE, [id.busy]: IDLE }, [id.busy]);
  turnBegins(engine, id.busy);
  tree(engine, id, [[id.busy]]);
  const sent = JSON.parse(await sendMail(room, id.lead, { ...note, to: id.busy }));
  assert.equal(sent.state, "held until the recipient can take it");
  assert.equal(engine.holding(id.busy)?.mails, 1);
});

test("the open seats are asked for once when a title, the team or an empty `to` must be resolved", async () => {
  const id = names("lead", "peer", "old", "boss");
  const { room, engine, asked } = roomOf({ [id.boss]: IDLE, [id.lead]: IDLE, [id.peer]: IDLE, [id.old]: IDLE }, [
    id.boss,
    id.lead,
    id.peer,
  ]);
  // an archived seat and its successor carry one title: only the open one answers to it
  tree(engine, id, [
    [id.old, "[Peer] indexer"],
    [id.peer, "[Peer] indexer"],
  ]);

  const titled = JSON.parse(await sendMail(room, id.lead, { ...note, to: "indexer" }));
  assert.equal(engine.storeOf(id.peer, false)!.deliveries(titled.sent)[0].seat, id.peer);
  assert.equal(asked.live, 1);

  const team = JSON.parse(await sendMail(room, id.lead, { subject: "main moved", body: "Rebase.", to: "team" }));
  assert.deepEqual(
    engine
      .storeOf(id.peer, false)!
      .deliveries(team.sent)
      .map((d) => d.seat),
    [id.peer],
  );
  assert.equal(asked.live, 2);

  // a lead with seats under it must name one
  const empty = await refusedWith(sendMail(room, id.lead, { ...note }));
  assert.equal(empty.code, "NO_RECIPIENT");
  assert.deepEqual(empty.fix, {
    to: ["owner", label(id.peer, "peer", "indexer")],
  });
  assert.equal(asked.live, 3);
});

test("a refusal that lists the seats one may write to asks the app for the open ones, once", async () => {
  const id = names("lead", "peer", "other", "gone", "boss");
  const { room, engine, asked } = roomOf({ [id.boss]: IDLE, [id.lead]: IDLE, [id.peer]: IDLE, [id.other]: IDLE }, [
    id.boss,
    id.lead,
    id.peer,
    id.other,
  ]);
  tree(engine, id, [
    [id.peer, "[Peer] indexer"],
    [id.gone, "[Peer] parser"],
  ]);
  engine.rememberSeat(seat(id.other, "lead", id.boss));
  const reachable = {
    to: ["owner", label(id.peer, "peer", "indexer")],
  };

  // a route the workflow closes
  const route = await refusedWith(sendMail(room, id.lead, { ...note, to: id.other }));
  assert.equal(route.code, "ROUTE_REFUSED");
  assert.match(route.message, /route lead>lead is off/);
  assert.deepEqual(route.fix, reachable);
  assert.equal(asked.live, 1);

  // a seat the daemon no longer has
  const gone = await refusedWith(sendMail(room, id.lead, { ...note, to: id.gone }));
  assert.equal(gone.code, "RECIPIENT_GONE");
  assert.deepEqual(gone.fix, reachable);
  assert.equal(asked.live, 2);

  // a word that names no seat
  const unknown = await refusedWith(sendMail(room, id.lead, { ...note, to: "nobody-by-that-name" }));
  assert.equal(unknown.code, "UNKNOWN_RECIPIENT");
  assert.deepEqual(unknown.fix, reachable);
  assert.equal(asked.live, 3);
});

test("a Supervisor HQ opened is not shown HQ as its owner among the seats it may write to", async () => {
  const id = names("hq", "boss", "lead");
  const { room, engine } = roomOf({ [id.hq]: IDLE, [id.boss]: IDLE, [id.lead]: IDLE }, [id.hq, id.boss, id.lead]);
  engine.rememberSeat(seat(id.hq, "hq", null));
  engine.rememberSeat(seat(id.boss, "supervisor", id.hq));
  engine.rememberSeat(seat(id.lead, "lead", id.boss, "[Lead] stream"));
  const unknown = await refusedWith(sendMail(room, id.boss, { ...note, to: "nobody-by-that-name" }));
  assert.equal(unknown.code, "UNKNOWN_RECIPIENT");
  assert.deepEqual(unknown.fix, { to: [label(id.lead, "lead", "stream")] });
});

test("a mail to a seat the room has forgotten is refused with a message, as one to a seat the app lost is", async () => {
  const id = names("lead", "peer", "boss");
  let at = Date.now();
  const { room, engine } = roomOf({ [id.boss]: IDLE, [id.lead]: IDLE }, [id.boss, id.lead], {
    now: () => new Date(at),
  });
  tree(engine, id, [[id.peer, "[Peer] indexer"]]);
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} };
  const gc = new Collector(
    room.host as never,
    engine,
    policy as never,
    () => {},
    () => {},
    () => [],
    scratchOf(),
  );
  const refused = () => refusedWith(sendMail(room, id.lead, { ...note, to: id.peer }));

  await gc.run();
  assert.equal((await refused()).code, "RECIPIENT_GONE");
  at += (KEEP_LOG_DAYS + 1) * 86_400_000;
  await gc.run();
  const forgotten = await refused();
  assert.equal(forgotten.code, "UNKNOWN_RECIPIENT");
  assert.match(forgotten.message, /names no seat you can write to/);
  assert.deepEqual(forgotten.fix, { to: ["owner"] });
});

test("when the app lists no seats, or cannot, every seat of the room counts as open", async () => {
  const id = names("lead", "peer", "boss");
  for (const open of [[], new Error("the daemon is busy")]) {
    const { room, engine } = roomOf({ [id.lead]: IDLE, [id.peer]: IDLE }, open);
    tree(engine, id, [[id.peer, "[Peer] indexer"]]);
    const sent = JSON.parse(await sendMail(room, id.lead, { ...note, to: "indexer" }));
    assert.equal(sent.state, "delivered");
  }
});

test("the recipients' statuses are read together, not one after another", async () => {
  const id = names("lead", "a", "b", "c", "boss");
  const gate = deferred();
  const started: string[] = [];
  const slow = (agent: string) => ({
    ...IDLE,
    refresh: async () => {
      started.push(agent);
      if (started.length <= 3) await gate.promise;
    },
  });
  const { room, engine } = roomOf({ [id.lead]: IDLE, [id.a]: slow(id.a), [id.b]: slow(id.b), [id.c]: slow(id.c) }, [
    id.a,
    id.b,
    id.c,
  ]);
  tree(engine, id, [[id.a], [id.b], [id.c]]);
  const sending = sendMail(room, id.lead, { ...note, to: [id.a, id.b], cc: [id.c] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started.sort(), [id.a, id.b, id.c].sort(), "every status was asked for before any answered");
  gate.resolve();
  await sending;
});

test("a stop order ends the turn of every seat at work under the stopped one, in its turn or waiting on a permission, and leaves one at rest; the app is asked which once", async () => {
  const id = names("lead", "peer", "deep", "asks", "rest", "boss");
  const heard: Record<string, string[]> = { [id.deep]: [], [id.asks]: [], [id.rest]: [] };
  const hears = (agent: string, status: string) => ({
    ...IDLE,
    current: () => ({ status }),
    deliver: delivered((text) => void heard[agent].push(text)),
  });
  const engine = engineOver({
    [id.lead]: IDLE,
    [id.peer]: IDLE,
    [id.deep]: hears(id.deep, "running"),
    [id.asks]: hears(id.asks, "idle"),
    [id.rest]: hears(id.rest, "idle"),
  });
  turnBegins(engine, id.deep);
  let asked = 0;
  const live = async () => {
    asked += 1;
    const open = await openList([id.peer, id.rest])();
    return open
      .set(id.deep, { id: id.deep, status: "running", waiting: false } as LiveSeat)
      .set(id.asks, { id: id.asks, status: "idle", waiting: true } as LiveSeat);
  };
  tree(engine, id, [[id.peer]]);
  engine.rememberSeat(seat(id.deep, "peer", id.peer, "[Peer] deep"));
  engine.rememberSeat(seat(id.asks, "peer", id.peer, "[Peer] asks"));
  engine.rememberSeat(seat(id.rest, "peer", id.peer, "[Peer] rest"));
  const stopped = JSON.parse(
    await sendMail(mailRoom(engine, { host: { live } }), id.lead, {
      signal: "STOP",
      subject: "wrong branch",
      body: "Stop.",
      to: id.peer,
    }),
  );
  assert.deepEqual(stopped.stopped_with_it.sort(), ["peer [Peer] asks", "peer [Peer] deep"]);
  assert.equal(heard[id.deep].length, 1, "the seat at work was sent the stop");
  assert.equal(heard[id.asks].length, 1, "the seat waiting on a permission was sent the stop");
  assert.deepEqual(heard[id.rest], [], "a seat at rest under the stopped one is not stopped");
  assert.equal(asked, 1);
});

test("a stop order whose reader's state the call could not read says so to its sender, and tells the reader nothing of a turn", async () => {
  const id = names("lead", "peer", "boss");
  const unread = { ...IDLE, refresh: async () => Promise.reject(new Error("the daemon did not answer")) };
  const { room, engine } = roomOf({ [id.lead]: IDLE, [id.peer]: unread, [id.boss]: IDLE }, [id.lead, id.peer]);
  tree(engine, id, [[id.peer]]);
  const stopped = JSON.parse(
    await sendMail(room, id.lead, { signal: "STOP", subject: "halt", body: "Stop.", to: id.peer }),
  );
  assert.equal(stopped.state, "its state was not read");
  assert.equal(engine.storeOf(id.peer, false)!.get(stopped.sent)!.why, "the seat above you stopped this work");
});

test("a stop order to a seat in its turn, or waiting on a permission in it, with no seat at work under it, tells it and its sender that its turn was ended, and names no seat", async () => {
  const id = names("lead", "asks", "peer", "boss");
  const heard: Record<string, string[]> = { [id.lead]: [], [id.asks]: [] };
  const reads = (agent: string, current: object) => ({
    ...IDLE,
    current: () => current,
    deliver: delivered((text) => void heard[agent].push(text)),
  });
  const { room, engine } = roomOf(
    {
      [id.lead]: reads(id.lead, { status: "running" }),
      [id.asks]: reads(id.asks, { status: "running", pendingPermissions: [{}] }),
      [id.peer]: IDLE,
      [id.boss]: IDLE,
    },
    [id.lead, id.asks, id.peer],
  );
  tree(engine, id, [[id.peer]]);
  engine.rememberSeat(seat(id.asks, "lead", id.boss));
  for (const reader of [id.lead, id.asks]) {
    turnBegins(engine, reader);
    const stopped = JSON.parse(
      await sendMail(room, id.boss, { signal: "STOP", subject: "halt", body: "Stop.", to: reader }),
    );
    assert.equal(stopped.state, "its running turn was ended", reader);
    assert.equal(stopped.stopped_with_it, undefined, reader);
    assert.equal(
      /\snote="([^"]*)"/.exec(heard[reader].at(-1) ?? "")?.[1],
      "the seat above you stopped this work; the turn you were in was ended to bring you this",
      reader,
    );
  }
});

test("a stop order whose reader the app's list does not give does not read it as held, though the room holds it at work between turns", async () => {
  const id = names("lead", "peer", "boss");
  const engine = engineOver({
    [id.lead]: IDLE,
    [id.peer]: { ...IDLE, current: () => ({ status: "running" }) },
    [id.boss]: IDLE,
  });
  tree(engine, id, [[id.peer]]);
  const room = mailRoom(engine, { host: { live: async () => new Map<string, LiveSeat>() } });
  room.finishes.began(id.peer);
  const stopped = JSON.parse(
    await sendMail(room, id.lead, { signal: "STOP", subject: "halt", body: "Stop.", to: id.peer }),
  );
  assert.notEqual(stopped.state, "it was between turns, held by work it left running");
});

test("a stop order to a seat the app gives running with no turn open does not read it as held unless the room holds it at work between turns", async () => {
  const id = names("lead", "peer", "boss");
  const engine = engineOver({
    [id.lead]: IDLE,
    [id.peer]: { ...IDLE, current: () => ({ status: "running" }) },
    [id.boss]: IDLE,
  });
  tree(engine, id, [[id.peer]]);
  const live = async () =>
    (await openList([id.lead])()).set(id.peer, {
      id: id.peer,
      status: "running",
      waiting: false,
      turnStartedAt: null,
    } as LiveSeat);
  const stopped = JSON.parse(
    await sendMail(mailRoom(engine, { host: { live } }), id.lead, {
      signal: "STOP",
      subject: "halt",
      body: "Stop.",
      to: id.peer,
    }),
  );
  assert.notEqual(stopped.state, "it was between turns, held by work it left running");
});

test("a seat at rest under a stopped one that knows nothing of the room is told nothing of the stop, though seats under it were stopped", async () => {
  const id = names("lead", "peer", "deep", "boss");
  const heard: string[] = [];
  const engine = engineOver({
    [id.lead]: IDLE,
    [id.peer]: { ...IDLE, deliver: delivered((text) => void heard.push(text)) },
    [id.deep]: { ...IDLE, current: () => ({ status: "running" }) },
    [id.boss]: IDLE,
  });
  tree(engine, id, [[id.peer]]);
  engine.rememberSeat(seat(id.deep, "peer", id.peer, "[Peer] deep"));
  const live = async () =>
    (await openList([id.lead, id.peer])()).set(id.deep, { id: id.deep, status: "running", waiting: false } as LiveSeat);
  const stopped = JSON.parse(
    await sendMail(mailRoom(engine, { host: { live } }), id.boss, {
      signal: "STOP",
      subject: "halt",
      body: "Stop.",
      to: id.lead,
    }),
  );
  assert.deepEqual(stopped.stopped_with_it, ["peer [Peer] deep"]);
  assert.deepEqual(engine.storeOf(id.peer, false)?.received(id.peer, 5, new Date().toISOString()) ?? [], []);
  assert.deepEqual(heard, []);
  const toLead = engine.storeOf(id.lead, false)?.received(id.lead, 5, new Date().toISOString()) ?? [];
  assert.deepEqual(
    toLead.map((mail) => mail.id),
    [stopped.sent],
    "nothing meant for it goes to its Owner instead",
  );
});

test("a mail names at most the number of entries shared/mail.json allows in `to`, `cc` and `files`", async () => {
  const id = names("lead", "peer", "boss");
  const { room, engine } = roomOf({ [id.lead]: IDLE, [id.peer]: IDLE }, [id.peer]);
  tree(engine, id, [[id.peer]]);
  const most = (mailConfig as { namedMost: number }).namedMost;
  for (const field of ["to", "cc", "files"] as const) {
    const args = { ...note, to: id.peer, [field]: Array(most + 1).fill(id.peer) };
    const refused = await refusedWith(sendMail(room, id.lead, args));
    assert.equal(refused.code, "INVALID_ARGUMENT");
    assert.match(refused.message, new RegExp(`\`${field}\` names ${most + 1} entries; ${most} at most`));
  }
});

test("a mail posted again for the same id puts its entry in its thread's file once", async () => {
  const id = names("lead", "peer", "boss");
  const { engine } = roomOf({ [id.lead]: IDLE, [id.peer]: IDLE }, [id.peer]);
  tree(engine, id, [[id.peer]]);
  const kept = engine.keepReport({
    from: { agentId: id.peer, role: "peer" },
    to: id.lead,
    priority: "action",
    signal: "DONE",
    subject: "DONE: indexer",
    body: "Finished the indexer.",
    needs: "reply",
  });
  const report = engine.takeReport(id.peer)!;
  await engine.postReport(report);
  await engine.postReport(report);

  const thread = join(engine.folderOf(id.lead), "threads", `${kept.thread}.md`);
  assert.ok(existsSync(thread), "the thread has a file");
  const text = readFileSync(thread, "utf8");
  assert.equal(text.split(`## #${kept.id} ·`).length - 1, 1, text);
});

/** A Lead and its Peer whose app keeps what each is handed. */
function leadAndPeer(options: Partial<EngineOptions> = {}) {
  const id = names("lead", "peer", "boss");
  const got: Record<string, string[]> = { [id.lead]: [], [id.peer]: [] };
  const keeps = (seat: string) => ({ ...IDLE, deliver: delivered((text) => void got[seat].push(text)) });
  const { room, engine } = roomOf(
    { [id.lead]: keeps(id.lead), [id.peer]: keeps(id.peer), [id.boss]: IDLE },
    [],
    options,
  );
  tree(engine, id, [[id.peer]]);
  return { id, got, room, engine };
}

test("a Peer, which reads a mail only whole, takes a body of the room's mailChars and refuses one character more with that number; where mailChars is above what one delivery leaves a body, that smaller bound stands, and a body at it is handed whole in one delivery", async () => {
  const shown = leadAndPeer();
  const body = "y".repeat(MAIL_CHARS);
  await sendMail(shown.room, shown.id.lead, { to: shown.id.peer, subject: "the log", body });
  assert.ok(shown.got[shown.id.peer].at(-1)?.includes(body), "the Peer was not handed it whole");
  const over = await refusedWith(
    sendMail(shown.room, shown.id.lead, { to: shown.id.peer, subject: "the log", body: `${body}y` }),
  );
  assert.equal(over.code, "INVALID_ARGUMENT");
  assert.match(over.message, new RegExp(`reads a mail only whole, ${MAIL_CHARS} characters at most`));
  shown.engine.close();

  const wide = leadAndPeer({ mailChars: 2 * mailConfig.deliveryChars });
  const past = await refusedWith(
    sendMail(wide.room, wide.id.lead, {
      to: wide.id.peer,
      subject: "the log",
      body: "z".repeat(mailConfig.deliveryChars),
    }),
  );
  assert.equal(past.code, "INVALID_ARGUMENT");
  const most = Number(/reads a mail only whole, (\d+) characters at most/.exec(past.message)?.[1]);
  assert.ok(most > MAIL_CHARS && most < mailConfig.deliveryChars, past.message);
  const fits = "z".repeat(most);
  await sendMail(wide.room, wide.id.lead, { to: wide.id.peer, subject: "the log", body: fits });
  const handed = wide.got[wide.id.peer].at(-1) ?? "";
  assert.ok(handed.includes(fits) && handed.length <= mailConfig.deliveryChars, `${handed.length} characters`);
  wide.engine.close();
});

test("a mail one delivery could not hand alone is refused at the call: to a Peer, a body that with the files it names passes what one delivery holds; to a Lead, files whose names alone pass it", async (t) => {
  const dir = mkdtempSync(join(PROJECT, "tools-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "&".repeat(250));
  writeFileSync(file, "");
  const { id, room, engine } = leadAndPeer({ mailChars: 2 * mailConfig.deliveryChars });
  const files = Array.from({ length: mailConfig.namedMost }, () => file);
  const listed = files.join(", ").length;
  const body = "b".repeat(mailConfig.deliveryChars - listed);
  const toPeer = await refusedWith(sendMail(room, id.lead, { to: id.peer, subject: "the run", body, files }));
  assert.equal(toPeer.code, "INVALID_ARGUMENT");
  assert.match(toPeer.message, /reads a mail only whole, \d+ characters at most: put the rest in a file/);
  const toLead = await refusedWith(
    sendMail(room, id.boss, { to: id.lead, subject: "the run", body: "See the files.", files }),
  );
  assert.equal(toLead.code, "INVALID_ARGUMENT");
  assert.match(toLead.message, /does not fit one delivery to .*: name fewer files/);
  assert.equal(
    engine.storeOf(id.lead, false)?.received(id.lead, 5, new Date().toISOString()).length ?? 0,
    0,
    "the Lead was sent it",
  );
  engine.close();
});

/** A handle whose deliveries fail as a cut-off socket does, until `failing.now` is false; what it takes after is kept in `got`. */
function cutOff() {
  const failing = { now: true };
  const got: string[] = [];
  const handle = {
    ...IDLE,
    deliver: delivered((text) => (failing.now ? Promise.reject(new Error("socket hang up")) : void got.push(text))),
  };
  return { failing, got, handle };
}

/** What `reader`, whose first delivery was cut off, is handed by the room's next run, which finds `more` mails waiting behind it. */
async function handedAgain(engine: MailEngine, reader: ReturnType<typeof cutOff>, readerId: string, more: number) {
  const from = { agentId: "room", role: "system" };
  for (let n = 1; n <= more; n += 1)
    await engine.post({
      from,
      to: readerId,
      priority: "fyi",
      signal: "",
      subject: `then ${n}`,
      body: "then",
      needs: "nothing",
    });
  engine.unpause(readerId);
  await engine.deliver(readerId);
  const seats = engine.allSeats();
  engine.close();
  reader.failing.now = false;
  const again = engineOver({ [readerId]: reader.handle });
  for (const one of seats) again.rememberSeat(one);
  await again.deliver(readerId);
  again.close();
  return reader.got;
}

test("a stop order the call took at the most one delivery holds, with the room's note on it, its copy's first delivery cut off and handed again with mail behind it, goes in one delivery", async (t) => {
  const id = names("lead", "other", "boss");
  const lead = cutOff();
  const { room, engine } = roomOf({ [id.lead]: lead.handle, [id.other]: IDLE, [id.boss]: IDLE }, []);
  tree(engine, { ...id, lead: id.other }, []);
  engine.rememberSeat(seat(id.lead, "lead", id.boss));
  engine.pause(id.lead);
  turnBegins(engine, id.lead);
  await atBound(t, (args) => sendMail(room, id.boss, args), {
    to: id.other,
    cc: [id.lead],
    signal: "STOP",
    subject: "halt",
    body: "x".repeat(MAIL_CHARS),
    thread: "t".repeat(255),
  });
  const got = await handedAgain(engine, lead, id.lead, 120);
  assert.match(got[0] ?? "", /the seat above you stopped this work/, "the stop's copy was not handed");
  assert.match(got[0], /repeat="/, "the stop's copy was not handed again");
  for (const text of got) assert.ok(text.length <= mailConfig.deliveryChars, `a delivery of ${text.length} characters`);
});

test("the call refuses a mail to a seat of the room whose header would fit one delivery alone but not with the room's note at the most a note holds, saying by how much", async (t) => {
  const id = names("lead", "boss");
  const { room, engine } = roomOf({ [id.lead]: IDLE, [id.boss]: IDLE }, []);
  tree(engine, id, []);
  const dir = mkdtempSync(join(PROJECT, "tools-note-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // the names written take one delivery but for the more line and half the note's most
  const each = (mailConfig.deliveryChars - 100 - mailConfig.roomNoteChars / 2 - 600) / mailConfig.namedMost;
  const file = join(dir, `f${"&".repeat(Math.floor((each - 2 - dir.length - 2) / 5))}`);
  writeFileSync(file, "");
  const files = Array.from({ length: mailConfig.namedMost }, () => file);
  const refused = await refusedWith(
    sendMail(room, id.boss, { to: id.lead, subject: "the logs", body: "Read them.", files }),
  );
  const over = Number(
    /what it is written besides the body, the files named among it, is (\d+) characters too long/.exec(
      refused.message,
    )?.[1],
  );
  assert.ok(over > 0 && over <= mailConfig.roomNoteChars, refused.message.slice(0, 300));
  engine.close();
});

test("a Lead's open seats are read from the app for the text its turn opens with only where two seats are registered under it, and go only where the app has two open", async () => {
  const id = names("lead", "parser", "lexer");
  const engine = engineOver({});
  engine.rememberSeat(seatRecord(id.lead, "lead", null, {}));
  engine.rememberSeat(seatRecord(id.parser, "peer", id.lead, {}));
  let reads = 0;
  let open = [id.parser];
  const live = async () => {
    reads += 1;
    return openList(open)();
  };
  const room = mailRoom(engine, { host: { live }, lastUsage: new Map(), recovery: { pending: () => null } });
  assert.equal(await openSeatsText(room, id.lead), null);
  assert.equal(reads, 0, "the app was read for a Lead with one seat under it");
  engine.rememberSeat(seatRecord(id.lexer, "peer", id.lead, {}));
  assert.equal(await openSeatsText(room, id.lead), null, "a Lead the app has one seat open under was handed its seats");
  open = [id.parser, id.lexer];
  assert.match((await openSeatsText(room, id.lead)) ?? "", /^\[room\] 2 open seats under you, 0 at work\.\n/);
  assert.equal(reads, 2);
  engine.close();
});

test("a REJECT whose post fails before it is stored gives back the rejection it counted, of its task and its seat; one stored before its post failed keeps it, and its retry is answered as the first", async () => {
  const { id, room, engine } = leadAndPeer();
  const dir = mkdtempSync(join(PROJECT, "tools-rounds-"));
  Object.assign(room, {
    rounds: new Rounds(join(dir, "rounds.json")),
    seatRounds: new SeatRounds(join(dir, "seat-rounds.json")),
  });
  const verdict = { to: id.peer, signal: "REJECT", subject: "abc1 fails its test", body: "Repair it." };
  const post = engine.post.bind(engine);
  engine.post = async () => {
    throw new Error("the store is full");
  };
  await assert.rejects(sendMail(room, id.lead, verdict), /the store is full/);
  assert.deepEqual([room.rounds.rejected(id.peer), room.seatRounds.count(id.peer)], [0, 0]);
  engine.post = async (mail) => {
    await post(mail);
    throw new Error("handed to nobody");
  };
  await assert.rejects(sendMail(room, id.lead, verdict), /handed to nobody/);
  engine.post = post;
  await sendMail(room, id.lead, verdict);
  assert.deepEqual([room.rounds.rejected(id.peer), room.seatRounds.count(id.peer)], [1, 1]);
});

test("a REJECT to two Peers whose post fails before it is stored gives back what it counted of each, and one that goes counts each once", async () => {
  const id = names("lead", "peer", "other", "boss");
  const { room, engine } = roomOf({ [id.lead]: IDLE, [id.peer]: IDLE, [id.other]: IDLE, [id.boss]: IDLE }, []);
  tree(engine, id, [[id.peer], [id.other]]);
  const dir = mkdtempSync(join(PROJECT, "tools-rounds-two-"));
  Object.assign(room, {
    rounds: new Rounds(join(dir, "rounds.json")),
    seatRounds: new SeatRounds(join(dir, "seat-rounds.json")),
  });
  const counts = () => [id.peer, id.other].map((seat) => [room.rounds.rejected(seat), room.seatRounds.count(seat)]);
  const verdict = { to: [id.peer, id.other], signal: "REJECT", subject: "abc1 fails its test", body: "Repair it." };
  const post = engine.post.bind(engine);
  engine.post = async () => {
    throw new Error("the store is full");
  };
  await assert.rejects(sendMail(room, id.lead, verdict), /the store is full/);
  assert.deepEqual(counts(), [
    [0, 0],
    [0, 0],
  ]);
  engine.post = post;
  await sendMail(room, id.lead, verdict);
  assert.deepEqual(counts(), [
    [1, 1],
    [1, 1],
  ]);
});
