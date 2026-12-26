import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, mock, test } from "node:test";
import { databaseIn } from "../server/acceptance/store";
import { ACCEPTANCE_DIR } from "../server/paths";
import { repoWith } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { deferred, keptRetries, PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { turnOf, type TestSeat } from "./support/seats";
import { until } from "./support/until";

/** What a start of the room sends once: a room stopped while the app has yet to answer it lets go of nothing it has not sent, so the next start sends it as it would have gone; and what was planned before a turn that ended unheard waits for that turn to be read. */

const {
  agents,
  call,
  client,
  context,
  cutTurn,
  endTurn,
  fails,
  handsIn,
  history,
  holdLost,
  inBackground,
  notified,
  restart,
  seat,
  server,
  startsSeats,
  stops,
  turnEnds,
  typed,
  writes,
} = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"], {
  policy: (policy) => void (policy.room.recovery.delaysSeconds = [0, 0, 0]),
  timers: "minute",
});

const root = join(PROJECT, "..", "pass");
let supervisor: TestSeat;
let lead: TestSeat;

before(async () => {
  repoWith(root, { "a.js": "export const a = 1;\n" });
  registerProject(root, "pass");
  supervisor = await seat("sup-pass", "claude-supervisor", null, "[Supervisor] pass", root);
  lead = await seat("lead-pass", "claude-lead", supervisor.agent.id, "[Lead] pass", root);
});

const answers: (() => void)[] = [];
after(() => answers.forEach((answer) => answer()));

/** Holds the calls of `name` on `app` after its next `past`: when the first held was made, their answer, and `app` as it was. */
function holds(app: object, name: string, past = 0) {
  const on = app as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const as = on[name];
  const [made, answer] = [deferred(), deferred()];
  let calls = 0;
  answers.push(answer.resolve);
  on[name] = async (...args) => {
    if ((calls += 1) > past) {
      made.resolve();
      await answer.promise;
    }
    return as.apply(on, args);
  };
  return {
    made: made.promise,
    answer: () => answer.resolve(),
    again: () => void (on[name] = as),
    calls: () => calls,
  };
}

/** Lets what an answer of the app set going run. */
const settles = () => new Promise((resolve) => setTimeout(resolve, 50));

/** The room stops while a held call waits, answered just after the stop where `late`, else never; then that start's first two minutes, up to its `word`. */
async function stoppedAt(held: ReturnType<typeof holds>, late: boolean, word: () => boolean): Promise<void> {
  await held.made;
  await restart(async () => {
    held.again();
    if (late) held.answer();
    await settles();
  });
  mock.timers.tick(60_000);
  await until("the word of the next start", word);
  mock.timers.tick(60_000);
  await settles();
}

/** The mails of `reader` that hold `text`, one sent again as its delivery was cut counted once. */
const got = (reader: TestSeat, text: string) => [
  ...new Map(reader.inbox.filter((mail) => mail.includes(text)).map((mail) => [/id="(\d+)"/.exec(mail)?.[1], mail])),
];

const begins = (who: TestSeat, name: string) =>
  call("agent.turn.before", { agent: who.agent, turnId: name, turn: turnOf(name) }, context);

/** A Peer of the Lead's, or a Lead of the Supervisor's under `above`, whose first turn is told. */
async function opened(name: string, above = lead): Promise<TestSeat> {
  const role = above === lead ? "Peer" : "Lead";
  const who = await seat(name, `claude-${role.toLowerCase()}`, above.agent.id, `[${role}] ${name}`, root);
  await turnEnds(who, "Ready.");
  return who;
}

/** What `missed` does of a Peer in the gap is told once, as `told` counts it, at each start whose pass the room's stop cuts at one of its requests for the seat, whole passes making as many. */
async function atEachRequest(
  name: string,
  late: boolean,
  missed: (who: TestSeat) => Promise<unknown>,
  told: (who: TestSeat) => number,
): Promise<void> {
  const behind = async (which: string) => {
    const who = await opened(`${name}-${which}`);
    await restart(() => missed(who));
    return who;
  };
  const whole = await behind("whole");
  const asked = holds(agents[whole.agent.id], "refresh", Infinity);
  mock.timers.tick(60_000);
  await until("the whole pass", () => told(whole) > 0);
  await settles();
  asked.again();
  assert.ok(asked.calls() > 1);
  for (let request = 0; request < asked.calls(); request += 1) {
    const who = await behind(String(request));
    const held = holds(agents[who.agent.id], "refresh", request);
    mock.timers.tick(60_000);
    await stoppedAt(held, late, () => told(who) > 0);
    assert.equal(told(who), 1, `request ${request}`);
  }
}

/** The reports on record as the hand-ins of `writer`. */
function handIns(writer: string): number {
  const store = new DatabaseSync(databaseIn(ACCEPTANCE_DIR), { readOnly: true });
  try {
    return store.prepare("SELECT report FROM handins WHERE writer = ?").all(writer).length;
  } finally {
    store.close();
  }
}

for (const late of [true, false]) {
  const when = `where the app ${late ? "answers just after the stop" : "never answers"}`;

  test(`a turn that completed in the gap, the next one stopped, is told once though the room stops at any request of its start's pass for the seat, ${when}`, async () => {
    const work = (who: TestSeat) => `The ${who.agent.id} work is in.`;
    await atEachRequest(
      `peer-pass-${late}`,
      late,
      async (who) => {
        await turnEnds(who, work(who));
        await typed(who, "More.");
        await stops(who);
      },
      (who) => got(lead, work(who)).length,
    );
  });

  test(`a Lead's word on new work, its turn cut and resumed, is told once and as loud as uncut though the room stops in its finish, ${when}`, async () => {
    const name = `lead-new-${late}`;
    const one = await opened(name, supervisor);
    const below = await seat(`peer-new-${late}`, "claude-peer", name, "[Peer] new", root);
    await begins(one, `${name}-1`);
    await one.mail({ to: "owner", signal: "DONE", subject: "one", body: "The first is in." });
    await turnEnds(one, "The first is in.");
    await typed(below, "Go on.");
    await supervisor.mail({ to: name, subject: "two", body: "Now the second.", needs: "reply" });
    await begins(one, `${name}-2`);
    await cutTurn(one, "agent_reloaded");
    mock.timers.tick(60_000);
    await until("the resume", () => got(one, "RESUME").length > 0);
    const held = holds(client.agents, "list");
    void turnEnds(one, `The ${name} plan.`).catch(() => {});
    await stoppedAt(held, late, () => got(supervisor, `The ${name} plan.`).length > 0);
    assert.equal(got(supervisor, `The ${name} plan.`).length, 1);
  });

  test(`a Lead come to rest on a receipt, the work under it over, is told as at rest though the room stops in its finish, ${when}`, async () => {
    const name = `lead-rests-${late}`;
    const one = await opened(name, supervisor);
    const below = await seat(`peer-rests-${late}`, "claude-peer", name, "[Peer] rests", root);
    await typed(below, "Go on.");
    await typed(one, "Watch it.");
    await turnEnds(one, "It runs.");
    await stops(below);
    await supervisor.mail({ to: name, subject: "seen", body: "Thanks.", needs: "nothing" });
    await begins(one, `${name}-2`);
    const held = holds(client.agents, "list");
    void turnEnds(one, `The ${name} rest.`).catch(() => {});
    await stoppedAt(held, late, () => got(supervisor, `The ${name} rest.`).length > 0);
    assert.equal(got(supervisor, `The ${name} rest.`).length, 1);
  });

  test(`work a Peer hands in goes up once and is on record as its hand-in though the room stops before or in its report's way up, ${when}`, async () => {
    for (const [at, to] of [
      ["own", null],
      ["up", lead],
    ] as const) {
      const name = `peer-hands-${at}-${late}`;
      const one = await opened(name);
      await begins(one, `${name}-1`);
      await lead.mail({ to: name, subject: "note", body: "One more note." });
      const held = holds(agents[to?.agent.id ?? name], "deliver");
      void handsIn(one, `The ${name} work.`, root).catch(() => {});
      await stoppedAt(held, late, () => got(lead, `The ${name} work.`).length > 0);
      assert.equal(got(lead, `The ${name} work.`).length, 1, at);
      assert.equal(handIns(name), 1, at);
    }
  });

  test(`a report a Lead kept in its turn is all its Supervisor is told of that turn though the room stops in the report's way up, ${when}`, async () => {
    const name = `lead-keeps-${late}`;
    const one = await opened(name, supervisor);
    await begins(one, `${name}-1`);
    await one.mail({ to: "owner", signal: "DONE", subject: "kept", body: "The kept part is in." });
    const held = holds(agents[supervisor.agent.id], "deliver");
    const told = () => got(supervisor, name).filter(([, mail]) => !mail.includes("Ready."));
    void turnEnds(one, "All of it is in.").catch(() => {});
    await stoppedAt(held, late, () => told().length > 0);
    assert.deepEqual(
      told().map(([, mail]) => mail.includes("The kept part is in.")),
      [true],
    );
  });

  test(`a retry due as the room stops is sent once, ${when}`, async () => {
    for (const at of late ? ["refresh"] : ["refresh", "deliver"]) {
      const one = await opened(`peer-again-${at}-${late}`);
      await fails(one, "Overloaded", "overloaded");
      const held = holds(agents[one.agent.id], at);
      mock.timers.tick(60_000);
      await stoppedAt(held, late, () => one.inbox.length > 0);
      assert.equal(one.inbox.length, 1, at);
    }
  });
}

test("a failure for good of a seat nobody reads is on the person's list, and notified them, once though the room stops as it notifies them", async () => {
  const one = await seat("lead-lone", "claude-lead", null, "[Lead] lone", root);
  const watch = await opened("peer-watch");
  const held = holds((server as unknown as { notifications: object }).notifications, "send");
  void fails(one, "Invalid API key").catch(() => {});
  await typed(watch, "Go on.");
  void held.made.then(() => turnEnds(watch, "Watched.")).catch(() => {});
  await stoppedAt(held, true, () => got(lead, "Watched.").length > 0);
  const { waiting } = (await call("rpc room.waiting", {}, context)) as { waiting: { agentId?: string }[] };
  assert.equal(waiting.filter((entry) => entry.agentId === one.agent.id).length, 1);
  assert.equal(notified.filter((sent) => JSON.stringify(sent).includes(one.agent.id)).length, 1);
});

test("a finish a person's Stop ended tells nothing from the next start either, where the room stops in it", async () => {
  const one = await opened("peer-halted");
  const watch = await opened("peer-halted-watch");
  inBackground(one);
  await turnEnds(one, "The halted build runs.");
  await lead.mail({ to: one.agent.id, subject: "note", body: "One more note." });
  await typed(watch, "Go on.");
  const held = holds(agents[one.agent.id], "deliver");
  void stops(one).catch(() => {});
  void held.made.then(() => turnEnds(watch, "Watched the halted.")).catch(() => {});
  await stoppedAt(held, false, () => got(lead, "Watched the halted.").length > 0);
  assert.equal(got(lead, "The halted build runs.").length, 0);
});

test("a turn whose finish the room's stop cut is told once though the seat's next turn, begun with no room running, is stopped there", async () => {
  const one = await opened("peer-then");
  await begins(one, "peer-then-1");
  await lead.mail({ to: one.agent.id, subject: "note", body: "One more note." });
  const held = holds(agents[one.agent.id], "deliver");
  void turnEnds(one, "The work before is in.").catch(() => {});
  await held.made;
  await restart(async () => {
    held.again();
    await typed(one, "More.");
    await stops(one);
  });
  mock.timers.tick(60_000);
  await until("the word of the next start", () => got(lead, "The work before is in.").length > 0);
  await settles();
  assert.equal(got(lead, "The work before is in.").length, 1);
});

test("a handoff whose time to answer ran out by the clock while no room ran, its answer in a turn that ended there, is handed over at the start, and nobody is told it failed", async () => {
  const starts = startsSeats();
  const one = await opened("lead-slept", supervisor);
  await supervisor.call("seatwork_rotate", { agent_id: one.agent.id, why: "fresh context" });
  await begins(one, "lead-slept-1");
  await restart(async () => {
    await turnEnds(one, "The handoff: go on from a.js.");
    const file = join(ROOM_HOME, "rotations.json");
    const { [one.agent.id]: asked, ...others } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...others, [one.agent.id]: { ...asked, at: asked.at - 86_400_000 } }));
  });
  mock.timers.tick(60_000);
  await until("the successor", () => starts.length > 0);
  await settles();
  assert.equal(starts.length, 1);
  assert.deepEqual(got(supervisor, "ROTATION FAILED"), []);
});

test("a room that has stopped starts no successor, though the app answers it in the finish that hands over", async () => {
  const starts = startsSeats();
  const one = await opened("lead-hands-over", supervisor);
  const below = await seat("peer-hands-over", "claude-peer", one.agent.id, "[Peer] over", root);
  await typed(below, "Go on.");
  await supervisor.call("seatwork_rotate", { agent_id: one.agent.id, why: "fresh context" });
  await begins(one, "lead-hands-over-1");
  const held = holds(client.agents, "list");
  void turnEnds(one, "The handoff: go on from a.js.").catch(() => {});
  await held.made;
  const before = starts.length;
  await restart(async () => {
    held.again();
    held.answer();
    await settles();
    assert.equal(starts.length, before);
  });
});

for (const late of [true, false]) {
  const when = `where the app ${late ? "answers just after the stop" : "never answers"}`;

  test(`a seat whose turn began a wait on its quota is told above once though the room stops before or in that word's way up, ${when}`, async () => {
    const told = (who: TestSeat) => got(lead, "QUOTA").filter(([, mail]) => mail.includes(who.agent.id)).length;
    const runsOut = (who: TestSeat) => fails(who, "You've hit your usage limit. Try again later.");
    const missed = async (who: TestSeat) => {
      await typed(who, "Go on.");
      await runsOut(who);
      await typed(who, "More.");
      await stops(who);
    };
    await atEachRequest(`peer-out-${late}`, late, missed, told);
    for (const at of ["before", "up"]) {
      const name = `peer-quota-${at}-${late}`;
      const one = await opened(name);
      const held = at === "up" ? holds(agents[lead.agent.id], "deliver") : holds(agents[name], "refresh", 1);
      void runsOut(one).catch(() => {});
      await stoppedAt(held, late, () => told(one) > 0);
      assert.equal(told(one), 1, at);
    }
  });
}

test("the report a seat kept in a turn that ended in the gap goes up once, with that turn, and a resume planned before a turn that worked there is not sent", async () => {
  const kept = await opened("lead-kept", supervisor);
  const again = await opened("peer-worked");
  await begins(kept, "lead-kept-1");
  await kept.mail({ to: "owner", signal: "DONE", subject: "kept", body: "The kept work is in." });
  await fails(again, "Overloaded", "overloaded");
  await restart(async () => {
    await turnEnds(kept, "All of it is in.");
    await typed(again, "Go on.");
    await turnEnds(again, "It worked.");
  });
  mock.timers.tick(60_000);
  await until("both words", () => got(supervisor, "kept work").length > 0 && got(lead, "It worked.").length > 0);
  mock.timers.tick(60_000);
  await settles();
  assert.equal(supervisor.inbox.filter((mail) => mail.includes("lead-kept") && !mail.includes("Ready.")).length, 1);
  assert.deepEqual(again.inbox, []);
});

const PLACES = join(ROOM_HOME, "heard-turns.json");
const FINISHES = join(ROOM_HOME, "finishes.json");
const keptIn = (file: string): Record<string, any> => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});

/** The room's next minute goes by, up to `word`. */
async function minute(what: string, word: () => boolean): Promise<void> {
  mock.timers.tick(60_000);
  await until(what, word);
  await settles();
}

/** The mails the Lead was sent from a Peer, by the title each names its sender with, its first "Ready." left out. */
const reportsOf = (who: TestSeat) =>
  got(lead, `: ${who.agent.id}" subject=`).filter(([, mail]) => !mail.includes("\nReady."));

/** The plugin starts where no place of any seat's turns was kept before, as when catching up is first installed. */
const installed = () => restart(() => rmSync(PLACES, { force: true }));

/** The lines the room logs while `work` runs. */
async function logged(work: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const quiet = console.log;
  console.log = (line: unknown) => void lines.push(String(line));
  try {
    await work();
  } finally {
    console.log = quiet;
  }
  return lines;
}

test("a turn's end a stopped room takes once the next one told its seat's finish brings that finish back to no later start", async () => {
  const one = await opened("peer-overtaken");
  inBackground(one);
  await turnEnds(one, "The overtaken build runs.");
  const held = holds(agents[one.agent.id], "refresh");
  const ended = endTurn(one, []);
  await held.made;
  held.again();
  await restart(() => holdLost(one));
  await minute("the finish told by the next start", () => reportsOf(one).length > 0);
  held.answer();
  await ended;
  await settles();
  assert.deepEqual(Object.keys(keptIn(FINISHES)).includes(one.agent.id), false);
  await restart();
  mock.timers.tick(60_000);
  await settles();
  assert.equal(reportsOf(one).length, 1);
});

test("a seat a stopped room would wake once the next one saw it work is not resumed by a later start", async () => {
  const waits = await opened("peer-woken-late");
  const works = await opened("peer-wakes-late");
  for (const { agent } of [waits, works]) {
    const app = agents[agent.id] as { current(): object };
    const { current } = app;
    app.current = () => ({ ...current(), model: "claude-late" });
  }
  await fails(waits, "You've hit your usage limit. Try again later.");
  assert.ok(keptRetries().includes(waits.agent.id));
  await settles();
  const held = holds(client.agents, "list");
  const ended = turnEnds(works, "It worked.");
  await held.made;
  held.again();
  await restart();
  await typed(waits, "Go on.");
  await turnEnds(waits, "The wait is over.");
  assert.ok(!keptRetries().includes(waits.agent.id));
  held.answer();
  await ended;
  await settles();
  assert.ok(!keptRetries().includes(waits.agent.id), "the wait is back on disk");
  waits.inbox.length = 0;
  await restart();
  mock.timers.tick(60_000);
  await settles();
  assert.deepEqual(waits.inbox, []);
});

test("a turn's end a stopped room takes late loses no other seat the next one's places, so a turn of that seat missed after is told", async () => {
  const slow = await opened("peer-slow-end");
  const other = await opened("peer-placed");
  const { timeline } = agents[slow.agent.id] as { timeline: { refetch(options?: object): Promise<unknown> } };
  const { refetch } = timeline;
  await installed();
  timeline.refetch = async () => {
    throw new Error("the daemon is busy");
  };
  const held = holds(agents[slow.agent.id], "refresh", 1);
  const ended = turnEnds(slow, "The slow end.");
  await held.made;
  held.again();
  timeline.refetch = refetch;
  await restart();
  await minute("the places of the open seats", () => Object.hasOwn(keptIn(PLACES), other.agent.id));
  held.answer();
  await ended;
  await settles();
  await restart(() => turnEnds(other, "The placed work is in."));
  await minute("the missed turn", () => got(lead, "The placed work is in.").length > 0);
  assert.equal(got(lead, "The placed work is in.").length, 1);
});

test("a seat at rest before catching up was installed is told no turn from then, and its next, missed in a gap, once", async () => {
  const one = await opened("peer-had");
  await turnEnds(one, "The old work is in.");
  const all = await logged(async () => {
    await installed();
    await minute("its place", () => Object.hasOwn(keptIn(PLACES), one.agent.id));
  });
  const last = history(one.agent.id).read().entries.at(-1)!;
  assert.deepEqual([keptIn(PLACES)[one.agent.id].turn, keptIn(PLACES)[one.agent.id].seq], [last.turnId, last.seqEnd]);
  assert.equal(keptIn(PLACES)[one.agent.id].earlier.length, 1);
  assert.deepEqual(
    all.filter((line) => line.includes("with no room running")),
    [],
  );
  assert.equal(reportsOf(one).length, 1);
  await restart(() => turnEnds(one, "The new work is in."));
  await minute("the missed turn", () => got(lead, "The new work is in.").length > 0);
  assert.equal(got(lead, "The new work is in.").length, 1);
  assert.equal(reportsOf(one).length, 2);
});

for (const begun of ["as catching up is installed", "before the first minute after"])
  test(`a seat in a turn begun ${begun}, that ends in a gap, is told that turn once and none before it`, async () => {
    const early = begun.startsWith("as");
    const one = await opened(`peer-mid-${early}`);
    await turnEnds(one, "The earlier work is in.");
    if (early) await typed(one, "Go on.");
    await installed();
    if (early) mock.timers.tick(60_000);
    else await typed(one, "Go on.");
    await until("its place", () => Object.hasOwn(keptIn(PLACES), one.agent.id));
    await restart(() => turnEnds(one, `The ${one.agent.id} work is in.`));
    await minute("the missed turn", () => got(lead, `The ${one.agent.id} work is in.`).length > 0);
    assert.equal(got(lead, `The ${one.agent.id} work is in.`).length, 1);
    assert.equal(reportsOf(one).length, 2);
  });

test("a turn the seat's history shows ended as its place is first kept, its end yet to be heard, is told once when it is", async () => {
  const one = await opened("peer-crossing");
  await typed(one, "Go on.");
  const app = agents[one.agent.id] as { current(): object };
  const { current } = app;
  const { turnId } = (current() as { activeTurn: { turnId: string } }).activeTurn;
  await installed();
  writes(one, [{ type: "assistant_message", text: "The crossing work is in." }]);
  history(one.agent.id).completed(turnId);
  app.current = () => ({ ...current(), status: "idle", activeTurn: undefined });
  await minute("its place", () => keptIn(PLACES)[one.agent.id]?.turn === turnId);
  app.current = current;
  await endTurn(one, []);
  assert.equal(got(lead, "The crossing work is in.").length, 1);
});

test("a turn a stopping room has yet to take, its place kept meanwhile from the seat's history, is told once by the next start", async () => {
  const one = await opened("peer-crossed");
  await typed(one, "Go on.");
  await installed();
  const held = holds(agents[one.agent.id], "refresh");
  const ended = turnEnds(one, "The crossed work is in.");
  await held.made;
  held.again();
  await minute("its place", () => Object.hasOwn(keptIn(PLACES), one.agent.id));
  await restart(async () => {
    held.answer();
    await ended;
  });
  await minute("the turn", () => got(lead, "The crossed work is in.").length > 0);
  assert.equal(got(lead, "The crossed work is in.").length, 1);
});

test("of a history too long to be read whole, a seat in a long turn as catching up is installed is told that turn alone", async () => {
  const one = await opened("peer-long");
  const steps = (count: number, turn: string) =>
    Array.from({ length: count }, (_, step) => ({ type: "assistant_message", text: `${turn} ${step}` }));
  for (let turn = 0; turn < 15; turn += 1)
    history(one.agent.id)
      .append(steps(200, `Old ${turn}`), `old-${turn}`)
      .completed(`old-${turn}`);
  await typed(one, "Go on.");
  writes(one, steps(250, "Step"));
  await installed();
  await minute("its place", () => Object.hasOwn(keptIn(PLACES), one.agent.id));
  const all = await logged(async () => {
    await restart(() => turnEnds(one, "The longest work is in."));
    await minute("the missed turn", () => got(lead, "The longest work is in.").length > 0);
  });
  assert.equal(all.filter((line) => line.includes(one.agent.id) && line.includes("with no room running")).length, 1);
  assert.equal(reportsOf(one).length, 1);
});

test("a seat whose place cannot be read keeps no other seat's from being kept, is said once, and is kept once it can be", async () => {
  const [dark, light] = [await opened("peer-dark"), await opened("peer-light")];
  const { timeline } = agents[dark.agent.id] as { timeline: { refetch(options?: object): Promise<unknown> } };
  const { refetch } = timeline;
  timeline.refetch = async () => {
    throw new Error("the daemon is busy");
  };
  const all = await logged(async () => {
    await installed();
    await minute("the other's place", () => Object.hasOwn(keptIn(PLACES), light.agent.id));
    mock.timers.tick(60_000);
    await settles();
  });
  assert.equal(all.filter((line) => line.includes(dark.agent.id) && line.includes("the daemon is busy")).length, 1);
  assert.equal(Object.hasOwn(keptIn(PLACES), dark.agent.id), false);
  timeline.refetch = refetch;
  await minute("its place", () => Object.hasOwn(keptIn(PLACES), dark.agent.id));
});

test("a finish of a seat whose project has no home keeps no other from being told at the start, stays on disk, is said once, and is told once the home is back", async () => {
  const far = join(PROJECT, "..", "homeless");
  repoWith(far, { "a.js": "export const a = 1;\n" });
  registerProject(far, "homeless");
  const above = await seat("lead-homeless", "claude-lead", null, "[Lead] homeless", far);
  const lost = await seat("peer-homeless", "claude-peer", above.agent.id, "[Peer] homeless", far);
  const well = await opened("peer-homed");
  for (const one of [lost, well]) {
    inBackground(one);
    await turnEnds(one, `The ${one.agent.id} build runs.`);
  }
  assert.deepEqual(Object.keys(keptIn(FINISHES)).slice(-2), [lost.agent.id, well.agent.id]);
  const registry = join(ROOM_HOME, "projects.json");
  const whole = readFileSync(registry, "utf8");
  const all = await logged(async () => {
    await restart(() => {
      for (const one of [lost, well]) holdLost(one);
      const { projects, ...rest } = JSON.parse(whole) as { projects: { cwd: string }[] };
      writeFileSync(registry, JSON.stringify({ ...rest, projects: projects.filter((one) => one.cwd !== far) }));
    });
    await minute("the other's finish", () => got(lead, "The peer-homed build runs.").length > 0);
    mock.timers.tick(60_000);
    await settles();
  });
  assert.equal(got(lead, "The peer-homed build runs.").length, 1);
  assert.ok(Object.hasOwn(keptIn(FINISHES), lost.agent.id), "the finish that could not be told is gone from disk");
  assert.equal(all.filter((line) => line.includes(lost.agent.id) && line.includes("was not told")).length, 1);
  writeFileSync(registry, whole);
  await minute("its finish", () => got(above, "The peer-homeless build runs.").length > 0);
  assert.equal(got(above, "The peer-homeless build runs.").length, 1);
  assert.ok(!Object.hasOwn(keptIn(FINISHES), lost.agent.id));
});

test("a room with no open seat says so in the file of the places it keeps", async () => {
  const { list } = client.agents;
  client.agents.list = async () => ({ entries: [] });
  await installed();
  await minute("the file", () => existsSync(PLACES));
  assert.deepEqual(keptIn(PLACES), {});
  client.agents.list = list;
});
