import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";

/** A seat's own wake that falls due while the seat is in a turn, over the room's clock: its WAKE waits for the turn's end. */

const { call, context, seat, turnEnds } = pluginRoom(["claude-supervisor", "claude-lead"], { timers: "clock" });

let turns = 0;
/** A turn of `who` begins. */
const startTurn = (who: TestSeat) => {
  const turnId = `own-wake-${(turns += 1)}`;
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

/** A Supervisor and a Lead that set itself a wake in a turn that ended. */
async function leadWithWake(name: string, note: string, minutes: number) {
  const supervisor = await seat(`supervisor-${name}`, "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, "[Lead] stream");
  await startTurn(lead);
  const { wake } = JSON.parse(await lead.mail({ action: "wake", in_minutes: minutes, note }));
  await turnEnds(lead, "planned; one Peer runs");
  await minutesPass(1);
  return { supervisor, lead, wake: Number(wake) };
}

test("a seat's own wake that fired while it was in a turn is canceled by unwake: its WAKE waiting unread is withdrawn, and the turn's end delivers none", async () => {
  // The real project #197: unwake 16 was refused UNKNOWN_WAKE while its WAKE waited, and the WAKE came after the DONE
  const { lead, wake } = await leadWithWake("unwake-fired", "check the shader review", 5);
  await startTurn(lead);
  await minutesPass(7);
  assert.deepEqual(wakes(lead.inbox), [], "a WAKE reached a seat in its turn");
  const receipt = JSON.parse(await lead.mail({ action: "unwake", id: wake }));
  assert.equal(receipt.canceled, wake);
  await turnEnds(lead, "the review is in; nothing waits");
  await minutesPass(2);
  assert.deepEqual(wakes(lead.inbox), []);
  const again = JSON.parse(await lead.mail({ action: "unwake", id: wake }).catch((error) => error.message));
  assert.equal(again.error.code, "UNKNOWN_WAKE", "a wake whose mail was withdrawn is gone");
});

test("a DONE closes the seat's own wake that fired while it was in a turn, set before that turn, its WAKE unread; one set in the DONE's turn stays", async () => {
  const { supervisor, lead } = await leadWithWake("done-fired", "if the review has not returned, look at the seats", 5);
  await startTurn(lead);
  await lead.mail({ action: "wake", in_minutes: 2, note: "rerun the bench on the pushed main" });
  await minutesPass(7);
  assert.deepEqual(wakes(lead.inbox), [], "a WAKE reached a seat in its turn");
  await lead.mail({ to: "owner", signal: "DONE", body: "main is pushed and the APK is built" });
  await turnEnds(lead, "main is pushed and the APK is built");
  await minutesPass(2);
  assert.match(supervisor.inbox.at(-1)!, /subject="DONE/);
  const woken = wakes(lead.inbox);
  assert.equal(woken.length, 1, "the wake set before the DONE's turn was delivered after it");
  assert.match(woken[0], /rerun the bench/);
  assert.doesNotMatch(woken[0], /review has not returned/);
});
