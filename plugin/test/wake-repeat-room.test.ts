import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";

/** A Lead's repeating wake-up over the room's own clock, hooks and minute pass: its WAKEs, one due in a turn, and its report at the end. */

const { call, context, seat, turnEnds } = pluginRoom(["claude-supervisor", "claude-lead"], { timers: "clock" });

let turns = 0;
/** A turn of `who` begins. */
const startTurn = (who: TestSeat) => {
  const turnId = `repeat-${(turns += 1)}`;
  return call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
};

/** The room's minute passes for `minutes`, each let run out before the next. */
async function minutesPass(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const wakes = (inbox: readonly string[]) => inbox.filter((text) => /subject="WAKE: /.test(text));

test("a Lead's repeating wake-up wakes it on the clock, holds its report quiet between WAKEs, waits out a turn, and its last turn's words reach its Supervisor", async () => {
  const supervisor = await seat("supervisor-repeat", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-repeat", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await startTurn(lead);
  const set = JSON.parse(await lead.mail({ action: "wake", every_minutes: 10, times: 3, note: "look at the CI run" }));
  assert.equal(set.times, 3);
  await turnEnds(lead, "the CI run is going; I look again in ten minutes");
  const told = supervisor.inbox.length;
  await minutesPass(11);
  assert.equal(wakes(lead.inbox).length, 1);
  assert.match(wakes(lead.inbox)[0], /this is 1 of 3; `unwake`/);
  await startTurn(lead);
  await minutesPass(2);
  await turnEnds(lead, "still running");
  await minutesPass(2);
  assert.equal(supervisor.inbox.length, told, "with nothing queued, the waiting wake-up alone holds the report quiet");
  await startTurn(lead);
  await minutesPass(8);
  assert.equal(wakes(lead.inbox).length, 1, "the second waits for the turn's end");
  await turnEnds(lead, "still running, the second look");
  await minutesPass(1);
  assert.equal(wakes(lead.inbox).length, 2);
  assert.match(wakes(lead.inbox)[1], /this is 2 of 3; `unwake`/);
  await startTurn(lead);
  await turnEnds(lead, "nothing new");
  await minutesPass(10);
  assert.equal(wakes(lead.inbox).length, 3);
  assert.match(wakes(lead.inbox)[2], /this is 3 of 3, the last\./);
  await startTurn(lead);
  await turnEnds(lead, "the CI run is green; the stream is done");
  await minutesPass(1);
  assert.match(supervisor.inbox.slice(told).join("\n"), /the CI run is green/);
  await minutesPass(30);
  assert.equal(wakes(lead.inbox).length, 3);
});
