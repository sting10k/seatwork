import assert from "node:assert/strict";
import { mock, test } from "node:test";
import bounds from "../shared/timeline.json";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject } from "./support/room";
import { turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { until } from "./support/until";

/** The room's waits for a sign of life across a computer's sleep: each starts again at the wake, and runs out only once the room was awake for its whole length. */

const SLEEP_MINUTES = 8 * 60;
const LOOPS = 100;
let silentMinutes = 0;
let handoffMinutes = 0;

const { agents, call, context, moves, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    timers: "clock",
    policy: (policy) => {
      policy.timeline.batchSeconds = 0;
      silentMinutes = policy.room.recovery.silentMinutes;
      handoffMinutes = policy.room.rotation.answerMinutes;
    },
    before: () => void registerProject(PROJECT, "demo"),
  },
);

/** One of the room's minutes passes on its clock, and what it starts runs out. */
async function minute(): Promise<void> {
  mock.timers.tick(60_000);
  for (let loop = 0; loop < LOOPS; loop += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** `what`, which `came` tells, comes once `minutes` of the room's have passed and at none before; `each` runs after each of those before. */
async function comesAfter(what: string, minutes: number, came: () => boolean, each = () => {}): Promise<void> {
  for (let passed = 1; passed < minutes; passed += 1) {
    await minute();
    assert.ok(!came(), `${what} came after ${passed} of ${minutes} minutes`);
    each();
  }
  mock.timers.tick(60_000);
  await until(`${what} after ${minutes} minutes`, came);
}

/** The computer sleeps `minutes` of the wall clock, no timer of the room running, and wakes: the room's first minute after it passes, and `came` has not come of the sleep. */
async function sleeps(what: string, came: () => boolean, minutes = SLEEP_MINUTES): Promise<void> {
  mock.timers.setTime(Date.now() + (minutes - 1) * 60_000);
  await minute();
  assert.ok(!came(), `${what} came at the wake`);
}

/** The mails `who` got whose subject starts with `signal`. */
const got = (who: TestSeat, signal: string) => who.inbox.filter((mail) => mail.includes(`subject="${signal}`));

/** A turn of `who` begins now. */
const begins = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The provider a start asked the app for, without its model. */
const providerOf = (one: SeatStart) => one.request.config.provider.split("/")[0];

let letHqStand = () => {};
const hqHeld = new Promise<void>((resolve) => (letHqStand = resolve));
let starts: SeatStart[] | null = null;
/** The starts the app takes for the file's tests: one of the room's own seat hangs until `letHqStand`. */
const startsOnce = (): SeatStart[] =>
  (starts ??= startsSeats({
    before: (request) => (request.config.provider.startsWith("claude-hq") ? hqHeld : undefined),
  }));

test("the room's own seat is started at the room's first minute, and a start on its way as the computer sleeps is given its minutes again before another", async () => {
  const hqs = () => startsOnce().filter((one) => providerOf(one) === "claude-hq");
  startsOnce();
  try {
    await comesAfter("the first start", 1, () => hqs().length === 1);
    let usual = 0;
    for (; hqs().length < 2 && usual < 60; usual += 1) await minute();
    assert.equal(hqs().length, 2, "a start that never showed was not followed by another");
    // asleep for a whole number of those waits, so that the room looks for its seat at the wake as it did at the start
    await sleeps("another start", () => hqs().length > 2, usual * 48);
    await comesAfter("another start", usual, () => hqs().length > 2);
  } finally {
    letHqStand();
  }
  await until("the seats", () => hqs().every((one) => one.seat));
});

test("a seat at work across the computer's sleep is not named silent, and one that stays silent is once it was so for silentMinutes since the wake, which its word says", async () => {
  const lead = await seat("lead-sleep", "claude-lead", null, "[Lead] stream");
  const working = await seat("work-sleep", "claude-peer", lead.agent.id, "[Peer] build");
  const stuck = await seat("dead-sleep", "claude-peer", lead.agent.id, "[Peer] store");
  await begins(working, "t-work");
  await begins(stuck, "t-dead");
  await minute();
  const named = () => got(lead, "QUIET").length > 0;
  await sleeps("a word of a silent seat", named);
  moves(working);
  await comesAfter("a word of a silent seat", silentMinutes, named, () => moves(working));
  await minute();
  const quiet = got(lead, "QUIET");
  assert.equal(quiet.length, 1, quiet.join("\n"));
  assert.match(quiet[0], /subject="QUIET: [^"]*dead-sle/);
  const since = Number(/for that long, the last (\d+) min of it since a gap in the room's clock/.exec(quiet[0])?.[1]);
  assert.equal(since, silentMinutes, quiet[0]);
  await turnEnds(working, "Built.");
  await turnEnds(stuck, "Stored.");
});

test("a seat silent since before the clock was set back is named once it was so for silentMinutes from there, its word counting no time below them", async (t) => {
  const lead = await seat("lead-back", "claude-lead", null, "[Lead] stream");
  const stuck = await seat("dead-back", "claude-peer", lead.agent.id, "[Peer] store");
  await begins(stuck, "t-back");
  await minute();
  const clock = Date.now;
  const back = t.mock.method(Date, "now", () => clock() - 3 * 3_600_000);
  const named = () => got(lead, "QUIET").length > 0;
  await minute();
  await comesAfter("a word of a silent seat", silentMinutes, named);
  back.mock.restore();
  const [quiet] = got(lead, "QUIET");
  const minutes = [...quiet.matchAll(/(-?\d+) min\b/g)].map((one) => Number(one[1]));
  assert.deepEqual(minutes, [silentMinutes, silentMinutes], quiet);
  await turnEnds(stuck, "Stored.");
});

test("a narrator whose prompt was in flight as the computer slept keeps its time to answer from the wake, and is let go once that ran out", async () => {
  const narrators = () => startsOnce().filter((one) => providerOf(one) === "codex-scribe" && one.seat);
  const before = narrators().length;
  const supervisor = await seat("sup-scribe", "claude-supervisor", null, "[Supervisor] demo");
  const lead = await seat("lead-scribe", "claude-lead", supervisor.agent.id, "[Lead] Payments");
  await turnEnds(lead, "I start the migration.");
  await until("the narrator", () => narrators().length > before);
  const archived: string[] = [];
  const narrator = narrators()[before].seat!.agent.id;
  Object.assign(agents[narrator], { archive: async () => void archived.push(narrator) });
  const letGo = () => archived.length > 0;
  await sleeps("the narrator's end", letGo);
  await comesAfter("the narrator's end", bounds.answerMinutes, letGo);
});

test("a handoff asked before the computer slept is waited for from the wake, and its asker is told once that ran out", async () => {
  const supervisor = await seat("sup-handoff", "claude-supervisor", null, "[Supervisor] demo");
  const lead = await seat("lead-handoff", "claude-lead", supervisor.agent.id, "[Lead] Parser");
  const handle = agents[lead.agent.id] as { current(): object };
  const shown = handle.current;
  handle.current = () => ({ ...shown(), model: "claude-opus-5-5" });
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await minute();
  const failed = () => got(supervisor, "ROTATION FAILED").length > 0;
  await sleeps("the word of the handoff", failed);
  await comesAfter("the word of the handoff", handoffMinutes, failed);
});
