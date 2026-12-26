import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, mock, test } from "node:test";
import { databaseIn } from "../server/acceptance/store";
import { ACCEPTANCE_DIR } from "../server/paths";
import { repoWith } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { deferred, PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { turnOf, type TestSeat } from "./support/seats";
import { until } from "./support/until";

/** What a start of the room sends once: a room stopped while the app has yet to answer it lets go of nothing it has not sent, so the next start sends it as it would have gone; and what was planned before a turn that ended unheard waits for that turn to be read. */

const {
  agents,
  call,
  client,
  context,
  cutTurn,
  fails,
  handsIn,
  inBackground,
  notified,
  restart,
  seat,
  server,
  startsSeats,
  stops,
  turnEnds,
  typed,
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
