import assert from "node:assert/strict";
import { mock, test } from "node:test";
import bounds from "../shared/timeline.json";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject } from "./support/room";
import { turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { until } from "./support/until";

/** The room's waits for a sign of life across a computer's sleep: each starts again at the wake, and runs out only once the room was awake for its whole length. */

const SLEEP_MS = 8 * 3_600_000;
const HQ_MINUTES = 10;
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

/** One of the room's minutes passes on its clock, and what it starts gets its time to run. */
async function minute(): Promise<void> {
  mock.timers.tick(60_000);
  for (const end = performance.now() + 15; performance.now() < end;)
    await new Promise((resolve) => setImmediate(resolve));
}

/** The room's minutes pass until `holds` does: how many it took; past `most` the test fails, saying `what` never came. */
async function minutesUntil(what: string, most: number, holds: () => boolean): Promise<number> {
  for (let count = 1; count <= most; count += 1) {
    await minute();
    if (holds()) return count;
  }
  return assert.fail(`${what} did not come in ${most} minutes awake`);
}

/** The computer sleeps: the wall clock goes on while no timer of the room runs. */
const sleeps = () => mock.timers.setTime(Date.now() + SLEEP_MS);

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
    assert.equal(await minutesUntil("the first start", 5, () => hqs().length === 1), 1);
    sleeps();
    const took = await minutesUntil("another start", HQ_MINUTES * 3, () => hqs().length > 1);
    assert.ok(took >= HQ_MINUTES, `another was started ${took} minutes after the wake`);
  } finally {
    letHqStand();
  }
  await until("both seats", () => hqs().every((one) => one.seat));
});

test("a seat at work across the computer's sleep is not named silent, and one that stays silent is once it was so for silentMinutes since the wake, which its word says", async () => {
  const lead = await seat("lead-sleep", "claude-lead", null, "[Lead] stream");
  const working = await seat("work-sleep", "claude-peer", lead.agent.id, "[Peer] build");
  const stuck = await seat("dead-sleep", "claude-peer", lead.agent.id, "[Peer] store");
  await begins(working, "t-work");
  await begins(stuck, "t-dead");
  await minute();
  sleeps();
  const took = await minutesUntil("the silent seat named", silentMinutes * 3, () => {
    const named = got(lead, "QUIET").length > 0;
    moves(working);
    return named;
  });
  assert.ok(took >= silentMinutes, `named ${took} minutes after the wake`);
  await minute();
  const quiet = got(lead, "QUIET");
  assert.equal(quiet.length, 1, quiet.join("\n"));
  assert.match(quiet[0], /subject="QUIET: [^"]*dead-sle/);
  const since = Number(/for that long, the last (\d+) min of it since a gap in the room's clock/.exec(quiet[0])?.[1]);
  assert.ok(since >= silentMinutes && since <= took, quiet[0]);
  await turnEnds(working, "Built.");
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
  sleeps();
  const took = await minutesUntil("the narrator let go", bounds.answerMinutes * 3, () => archived.length > 0);
  assert.ok(took >= bounds.answerMinutes, `let go ${took} minutes after the wake`);
});

test("a handoff asked before the computer slept is waited for from the wake, and its asker is told once that ran out", async () => {
  const supervisor = await seat("sup-handoff", "claude-supervisor", null, "[Supervisor] demo");
  const lead = await seat("lead-handoff", "claude-lead", supervisor.agent.id, "[Lead] Parser");
  const handle = agents[lead.agent.id] as { current(): object };
  const shown = handle.current;
  handle.current = () => ({ ...shown(), model: "claude-opus-5-5" });
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await minute();
  sleeps();
  const failed = () => got(supervisor, "ROTATION FAILED").length > 0;
  const took = await minutesUntil("the word of the handoff", handoffMinutes * 2, failed);
  assert.ok(took >= handoffMinutes, `told ${took} minutes after the wake`);
});
